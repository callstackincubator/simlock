/**
 * why: ADR 0010 §7: a gateway installs a component on its workers by asking each one, at the same
 * time, with the worker's own `component.install`. The gateway decides nothing a worker decides
 * (architecture rule 10): no policy, no disk check, no join. Each worker answers for itself, and
 * this module turns those answers into one result per worker. A lease request's install (ADR 0115,
 * `fleet-installs.ts`) asks one worker through the same relay, so the gateway still decides nothing
 * a worker decides.
 *
 * Every target ends in exactly one outcome (architecture rule 12). A worker's answer, the uplink
 * closing under the call, and the backstop are the three ways a call ends; whichever comes first
 * settles that worker's result, and anything that arrives after it -- a late answer, a late
 * progress update -- is dropped. The relay never cancels a worker's install: detaching from the
 * call is all it does.
 */
import type { z } from "zod";

import { isSimlockError } from "../contract/errors/index.js";
import { type ComponentProgress } from "../contract/relay/index.js";
import { OPERATIONS, WORKER_RESULT_MESSAGE_MAX_LENGTH } from "../contract/operations/index.js";
import { DispatchError } from "../dispatch/index.js";
import type { SimlockAdminClient } from "../admin/index.js";
import type { Clock } from "../ports/clock/index.js";
import {
  isUplinkLost,
  liveClient,
  type FleetViews,
  type WorkerDirectory,
  type WorkerDispatchTarget,
} from "./fleet-ports.js";
import type { WorkerView } from "./worker-registry.js";
import { errorMessage } from "../shared/error-message/index.js";

type RelayOperation = (typeof OPERATIONS)["worker.install-component"];
type RelayInput = z.infer<RelayOperation["input"]>;
type RelayOutput = z.infer<RelayOperation["output"]>;
type WorkerInstallResult = RelayOutput["results"][number];

/** why: ADR 0115 §4: a lease-started install names the requester and the model; the operator's call names neither. */
export type RelayCall = RelayInput & { readonly requesterId?: string; readonly model?: string };

const resultSchema = OPERATIONS["worker.install-component"].output.shape.results.element;

/**
 * why: What the gateway adds to a worker's own `downloads.timeoutMs` before it stops waiting for that
 * worker's answer. The worker's budget is the limit; this is only a backstop for a worker that
 * never answers at all (ADR 0010 §7).
 */
export const INSTALL_BACKSTOP_MARGIN_MS = 60_000;

export interface ComponentRelayOptions {
  readonly views: Pick<FleetViews, "view" | "views">;
  readonly directory: WorkerDirectory;
  readonly clock: Clock;
}

export interface ComponentRelayHooks {
  readonly onAsking?: (() => void) | undefined;
  readonly onProgress?: ((progress: ComponentProgress, workerId: string) => void) | undefined;
}

interface Target {
  readonly view: WorkerView;
  readonly link: WorkerDispatchTarget;
  readonly client: SimlockAdminClient;
  readonly timeoutMs: number;
}

export async function relayComponentInstall(
  options: ComponentRelayOptions,
  input: RelayCall,
  hooks: ComponentRelayHooks = {},
): Promise<RelayOutput> {
  const { targets, skipped } = resolveTargets(options, input.workers);
  hooks.onAsking?.();
  const asked = await Promise.all(
    targets.map((target) => askWorker(options.clock, target, input, hooks)),
  );
  return {
    results: [...asked, ...skipped].sort((left, right) =>
      left.workerId < right.workerId ? -1 : left.workerId > right.workerId ? 1 : 0,
    ),
  };
}

function resolveTargets(
  options: ComponentRelayOptions,
  workers: RelayInput["workers"],
): { readonly targets: readonly Target[]; readonly skipped: readonly WorkerInstallResult[] } {
  if (workers === "all") {
    const targets: Target[] = [];
    const skipped: WorkerInstallResult[] = [];
    for (const view of options.views.views()) {
      const target = askable(options.directory, view);
      if (typeof target === "string") {
        skipped.push(result(view, "skipped", { code: "WORKER_UNREACHABLE", message: target }));
      } else {
        targets.push(target);
      }
    }
    return { skipped, targets };
  }
  const views = workers.map((workerId) => {
    const view = options.views.view(workerId);
    if (view === undefined) {
      throw new DispatchError("UNKNOWN_WORKER", `Unknown worker: ${workerId}`, { workerId });
    }
    return view;
  });
  const targets = views.map((view) => {
    const target = askable(options.directory, view);
    if (typeof target === "string") {
      throw new DispatchError("WORKER_UNREACHABLE", target, { workerId: view.id });
    }
    return target;
  });
  return { skipped: [], targets };
}

/**
 * why: The one answer to "can this worker be asked": its uplink is open and compatible, and its config
 * has been read, which is where its own `downloads.timeoutMs` comes from. A drained worker can be:
 * draining stops new leases, not maintenance. The reason it cannot be asked, otherwise.
 */
function askable(directory: WorkerDirectory, view: WorkerView): Target | string {
  if (view.connection === "incompatible") {
    return `Worker ${view.id} speaks no protocol version this gateway supports`;
  }
  const link = directory.target(view.id);
  const client = liveClient(link);
  if (view.connection !== "connected" || link === undefined || client === undefined) {
    return `Worker ${view.id} is not connected`;
  }
  const timeoutMs = view.downloads?.timeoutMs;
  if (timeoutMs === undefined) {
    return `Worker ${view.id}'s config has not been read yet`;
  }
  return { client, link, timeoutMs, view };
}

/**
 * why: One worker's call. The backstop is that worker's own `downloads.timeoutMs` plus a minute,
 * measured from the send and never restarted (architecture rule 11). After an `installed`
 * answer the worker's view is refreshed with its catalog before the result counts, so the fleet
 * catalog lists the component by the time the relay answers -- unless that refresh failed or
 * the link closed, which `refresh` swallows; the next refresh brings it in then.
 */
async function askWorker(
  clock: Clock,
  target: Target,
  input: RelayCall,
  hooks: ComponentRelayHooks,
): Promise<WorkerInstallResult> {
  const settled = await new Promise<WorkerInstallResult>((resolve) => {
    let done = false;
    const finish = (value: WorkerInstallResult): void => {
      if (done) return;
      done = true;
      clock.cancel(backstop);
      resolve(value);
    };
    const backstop = clock.setTimer(target.timeoutMs + INSTALL_BACKSTOP_MARGIN_MS, () => {
      finish(
        result(target.view, "unknown", {
          code: "WORKER_UNREACHABLE",
          message: `Worker ${target.view.id} did not answer within its downloads.timeoutMs plus ${String(INSTALL_BACKSTOP_MARGIN_MS / 1000)}s; its install may still be running`,
        }),
      );
    });
    const onProgress = hooks.onProgress;
    // why: Sent at once; the async wrapper only turns a synchronous throw into a rejection, so every
    // way the call ends goes through `finish`.
    const call = (async () =>
      target.client.installComponent(
        {
          platform: input.platform,
          version: input.version,
          ...(input.requesterId === undefined ? {} : { requesterId: input.requesterId }),
          ...(input.model === undefined ? {} : { model: input.model }),
        },
        {
          onProgress: (progress) => {
            if (!done) onProgress?.(progress, target.view.id);
          },
        },
      ))();
    call.then(
      (answer) => {
        finish(
          bounded(target.view, result(target.view, answer.outcome, undefined, answer.version)),
        );
      },
      (error: unknown) => {
        finish(fromError(target.view, error));
      },
    );
  });
  // why: ADR 0115 §3: an `already-installed` answer to a gateway install means the fleet catalog missed a component the worker holds, so it is read again too.
  if (settled.outcome === "installed" || settled.outcome === "already-installed") {
    await target.link.refresh({ includeCatalog: true });
  }
  return settled;
}

// why: a lost uplink (`isUplinkLost`) means the worker never answered and its install carries on, so the result is
// `unknown`; `DOWNLOADS_DISABLED` is the worker's policy refusing, and anything else it answered is `failed`.

function fromError(view: WorkerView, error: unknown): WorkerInstallResult {
  if (isSimlockError(error)) {
    if (isUplinkLost(error)) {
      return result(view, "unknown", {
        code: "WORKER_UNREACHABLE",
        message: `The uplink to worker ${view.id} closed before it answered; its install may still be running`,
      });
    }
    const outcome = error.code === "DOWNLOADS_DISABLED" ? "refused" : "failed";
    return bounded(view, result(view, outcome, { code: error.code, message: error.message }));
  }
  const message = errorMessage(error);
  return bounded(view, result(view, "failed", { code: "INTERNAL", message }));
}

/** why: A worker's answer is a claim (safety rule 10): its message is cut to the contract's bound,
 * and an answer that still does not fit the contract is `failed` rather than relayed. */
function bounded(view: WorkerView, value: WorkerInstallResult): WorkerInstallResult {
  const cut =
    value.error === undefined
      ? value
      : {
          ...value,
          error: {
            code: value.error.code,
            message: value.error.message.slice(0, WORKER_RESULT_MESSAGE_MAX_LENGTH),
          },
        };
  if (resultSchema.safeParse(cut).success) return cut;
  return result(view, "failed", {
    code: "INTERNAL",
    message: `Worker ${view.id} answered with a result outside the contract`,
  });
}

function result(
  view: WorkerView,
  outcome: WorkerInstallResult["outcome"],
  error?: NonNullable<WorkerInstallResult["error"]>,
  version?: string,
): WorkerInstallResult {
  return {
    workerId: view.id,
    ...(view.label === undefined ? {} : { label: view.label }),
    outcome,
    ...(version === undefined ? {} : { version }),
    ...(error === undefined ? {} : { error }),
  };
}
