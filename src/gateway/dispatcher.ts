/**
 * why: the gateway's implementation of the daemon contract (ADR 0005 §32): "a second implementation
 * of the daemon contract's handlers, not a second contract". Same `runDispatch` pipeline, same
 * operation declarations, same role checks -- only the handlers differ, reading worker views
 * instead of a registry and leasing.
 *
 * Three populations of operations live in the table below:
 *
 * 1. **Answered from the fleet**: `status.get` and `catalog.get` (aggregated, §20/§21),
 *    `worker.*` (§8/§23, and ADR 0010 §7's `worker.install-component`, relayed to the workers it
 *    names by `./component-relay.ts`), `events.*` (the gateway's own bus, which carries every worker's
 *    republished events, §22), `config.get` (the gateway's own config, §34), `doctor.run` (the
 *    gateway's own config and tokens, ADR 0140; `fix` and `purgeOrphans` are refused), `token.*` (a
 *    gateway mints its own credentials, §24), `usage.get` (read from the gateway's own history by
 *    `createUsageReader`), and -- as of #118 -- the lease *lifecycle*
 *    (`lease.request`/`renew`/`release`/`cancel`/`release-all`) and `device.exec`, all forwarded
 *    through `FleetLeaseCoordinator`, and `baseline.save` (forwarded to the lease's worker),
 *    `baseline.list` (read from the views) and `baseline.remove` (forwarded to the worker it names).
 * 2. **Refused permanently** (`unsupportedByDesign`): `nuke.run`, `cleanup.run`, `warm.forget` and
 *    `driver.passthrough` (§34) -- operations that act on one machine's devices as a whole --
 *    and `component.install` (ADR 0010 §7), which installs on one machine; its message points at
 *    `worker.install-component`, which names the workers to install on. `component.list`,
 *    `component.available` and `component.remove` (§8) are about one machine's components.
 * 3. *(Formerly "refused until #118" -- the fleet queue, routing, and lease/exec forwarding this
 *    module now implements. Nothing is left in this population; the type below still enforces
 *    that every operation but `daemon.stop` is accounted for.)*
 *
 * `lease.list` and `list.get` read what the fleet's views and lease index report rather than
 * forwarding anything -- they are the fleet made *visible*, and #118's only change to them is
 * rewriting a gateway-issued lease's id/requester to its fleet-facing form (`FleetLeaseIndex#project`)
 * so a caller can round-trip it into `lease.renew`; a worker's own local lease is untouched.
 *
 * The one population that remains answers `UNSUPPORTED_IN_GATEWAY_MODE`; `details.operation` and
 * the message say why. The table is typed total over the contract minus `daemon.stop`, so a
 * newly declared operation is a compile error here until someone decides where it belongs.
 */
import type { HandoverOperations, LiveLeases, TokenOperations } from "../auth/index.js";
import type { z } from "zod";

import { createUsageReader, type UsageReader } from "../core/usage/index.js";
import { redactConfig } from "../core/config/index.js";
import type { EventBus } from "../bus/index.js";
import type { EventHistoryHandle } from "../history/index.js";
import { checkDowngrade, consoleUrlField } from "../contract/grammar/index.js";
import { inboxItems } from "../contract/inbox/index.js";
import { isSimlockError } from "../contract/errors/index.js";
import { EVENTS_PAGE_DEFAULT } from "../contract/events-page/index.js";
import {
  readsEveryLease,
  requestedDevice,
  withoutQuarantineMessages,
  type AutoUpdateStatus,
} from "../contract/index.js";
import { OPERATIONS, type OperationName } from "../contract/operations/index.js";
import {
  CredentialEvents,
  DispatchError,
  identityGet,
  principalAsRequester,
  runDispatch,
  runUpdateCall,
  securityFindings,
  eventsPageAnswer,
  usageAnswer,
  type DispatchSession,
  type UpdateControl,
  type ErasedHandler,
} from "../dispatch/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { aggregateCatalog, aggregateStatus, type AggregateStatusOptions } from "./aggregate.js";
import { relayComponentInstall } from "./component-relay.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import {
  isUplinkLost,
  liveClient,
  type WorkerDirectory,
  type WorkerDispatchTarget,
} from "./fleet-ports.js";
import type { GatewayWorkerClient } from "./worker-client.js";
import type { FleetLeaseIndex } from "./lease-index.js";
import type { WorkerRegistry } from "./worker-registry.js";

type Handler<Op extends OperationName> = (
  input: z.infer<(typeof OPERATIONS)[Op]["input"]>,
  session: DispatchSession,
) => Promise<unknown> | unknown;

type DeepReadonly<Value> = Value extends (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : Value extends object
    ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
    : Value;

/**
 * why: The config `config.get` answers with, as this module sees it: the contract's own shape, made
 * deeply readonly so `src/core`'s `Config` (which is) assigns into it. Declared this way rather
 * than by importing `Config` because `src/gateway` imports nothing from `core` (ADR 0005 §33),
 * and the gateway has no business with the type's *meaning* anyway -- it stores this value and
 * hands it back.
 */
export type GatewayConfig = DeepReadonly<z.infer<(typeof OPERATIONS)["config.get"]["output"]>>;

/** why: ADR 0035 §1; what `alerts.test` needs of a send, declared here because `src/gateway` may not import `src/alerts`. */
export type AlertTestOutcome =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false;
      readonly reason: "unknown-destination" | "stopped" | "status" | "unreachable" | "timeout";
      readonly status?: number;
      readonly error?: string;
    };

type DaemonUpdateOutput = z.infer<(typeof OPERATIONS)["daemon.update"]["output"]>;

/** why: the settings of this gateway's own config, read from its file (ADR 0099 §8). */
export interface GatewaySettings {
  get(): Promise<z.infer<(typeof OPERATIONS)["settings.get"]["output"]>>;
  set(
    input: z.infer<(typeof OPERATIONS)["settings.set"]["input"]>,
    session: DispatchSession,
  ): Promise<z.infer<(typeof OPERATIONS)["settings.set"]["output"]>>;
}

// why: ADR 0042 §6: the gateway's own update has no lease wait and goes straight to installing; `src/daemon` supplies it.
export interface GatewayUpdate {
  request(
    input: z.infer<(typeof OPERATIONS)["daemon.update"]["input"]>,
  ): Promise<Omit<DaemonUpdateOutput, "health" | "version">>;
  state(): Pick<DaemonUpdateOutput, "lastUpdateFailure" | "latestVersion" | "update">;
  restart(): Promise<void>;
}

export interface GatewayDispatcherOptions {
  readonly historyPath?: string;
  readonly config: GatewayConfig;
  readonly eventHistory: Pick<EventHistoryHandle, "replay" | "replayPage" | "status">;
  readonly workers: WorkerRegistry;
  /**
   * why: ADR 0035 §1; declared here, not imported from `src/alerts`, which this module may not
   * import. Posts one sample to the named alert destination and says what came of it.
   */
  readonly testDestination?: (destination: string) => Promise<AlertTestOutcome>;
  readonly directory: WorkerDirectory;
  readonly tokens?: TokenOperations;
  readonly eventBus: Pick<EventBus, "emit">;
  readonly handovers?: HandoverOperations;
  readonly liveLeases?: LiveLeases;
  readonly closeUplinksForToken?: (tokenId: string) => Promise<void>;
  // why: ADR 0081 §2: a revoked token's open sessions, streams and sockets close at once, as its uplinks do.
  readonly closeConnectionsForToken?: (tokenId: string) => void;
  readonly clock: Clock;
  readonly logger?: Logger;
  /** why: Classifies a thrown error for the `operation` log line (`classifyError` in production),
   * injected because `src/gateway` imports nothing from `src/core`. Unset or `undefined`:
   * `INTERNAL`. */
  readonly errorCode?: (error: unknown) => string | undefined;
  readonly health: () => "starting" | "running" | "failed";
  readonly version: string;
  readonly latestVersion: () => string | null;
  readonly update: GatewayUpdate;
  /** why: the gateway's `status.get` carries the rollout's skips and halt as a worker's carries its own (ADR 0125, I6). */
  readonly autoUpdate?: () => AutoUpdateStatus;
  /** why: ADR 0125 §11; the daemon builds it from the rollout. */
  readonly updateControl?: UpdateControl;
  /** why: the Node `doctor` judges; absent, this process's. */
  readonly nodeVersion?: string;
  // why: ADR 0099 §2; `src/daemon` supplies it, since it alone knows the config file's path and the options the config was loaded with.
  readonly settings?: GatewaySettings;
  readonly host: AggregateStatusOptions["host"];
  readonly load?: () => AggregateStatusOptions["load"];
  readonly awaitReady: () => Promise<void>;
  readonly coordinator: Pick<
    FleetLeaseCoordinator,
    | "request"
    | "cancelPending"
    | "renew"
    | "release"
    | "saveBaseline"
    | "releaseAll"
    | "releaseRun"
    | "exec"
    | "rotate"
    | "queueDepth"
    | "physicalQueueDepth"
    | "ownerId"
    | "leaseRequesterId"
    | "pendingRequestOwner"
    | "waitingRequests"
  >;
  readonly leaseIndex: Pick<
    FleetLeaseIndex,
    "project" | "all" | "isGatewayRequester" | "requesterPrefix" | "resolve" | "findByWorkerLease"
  >;
}

const UNKNOWN_DESTINATION: AlertTestOutcome = { ok: false, reason: "unknown-destination" };

function alertTestError(
  destination: string,
  result: Extract<AlertTestOutcome, { ok: false }>,
): DispatchError {
  switch (result.reason) {
    case "unknown-destination":
      return new DispatchError(
        "UNKNOWN_ALERT_DESTINATION",
        `No alert destination named "${destination}". Check gateway.alerts.destinations in the gateway's config.`,
        { destination },
      );
    case "stopped":
      return new DispatchError("DAEMON_STOPPING", "Gateway is stopping");
    case "status":
      return new DispatchError(
        "ALERT_SEND_FAILED",
        `${destination} answered HTTP ${result.status}`,
        {
          destination,
          status: result.status,
        },
      );
    case "timeout":
      return new DispatchError("ALERT_SEND_FAILED", `${destination} did not answer within 10 s`, {
        destination,
        error: "timeout",
      });
    case "unreachable": {
      const error = result.error ?? "network-error";
      return new DispatchError(
        "ALERT_SEND_FAILED",
        `${destination} could not be reached: ${error}`,
        {
          destination,
          error,
        },
      );
    }
  }
}

const UPDATE_UPLINK_BOUND_MS = 90_000;
const WORKER_DOWNGRADE_REMEDY =
  "To go back, add --allow-downgrade (allowDowngrade over HTTP). A worker that has the setting gateway.allowDowngrade must have it on too, and its daemon restarted since.";
/** why: ADR 0122 §3: below the console's 10 s give-up on a request, so a hung worker costs the operator a few seconds. */
const DRAIN_TELL_BOUND_MS = 5_000;

export class GatewayDispatcher {
  readonly #logger: Logger;
  readonly #dispatchLogger: Logger;
  readonly #handlers: Record<Exclude<OperationName, "daemon.stop">, ErasedHandler>;
  readonly #usage: UsageReader;
  readonly #credentialEvents: CredentialEvents;

  constructor(private readonly options: GatewayDispatcherOptions) {
    this.#credentialEvents = new CredentialEvents(options.eventBus, "gateway");
    this.#logger = options.logger ?? new NoopLogger();
    this.#usage = createUsageReader({
      fleet: { requesterPrefix: options.leaseIndex.requesterPrefix },
      historyPath: options.historyPath ?? "",
      opened: () => options.historyPath !== undefined && options.eventHistory.status().opened,
      tokenLabels: async () =>
        new Map(
          ((await options.tokens?.list()) ?? []).flatMap((token) =>
            token.label === undefined ? [] : [[token.id, token.label] as const],
          ),
        ),
      workers: () =>
        options.workers.views().map(({ id, label }) => ({
          id,
          ...(label === undefined ? {} : { label }),
        })),
    });
    this.#dispatchLogger = this.#logger.child("dispatch");
    this.#handlers = {
      "catalog.get": this.#catalogGet,
      "status.get": this.#statusGet,
      "config.get": this.#configGet,
      "doctor.run": this.#doctorRun,
      "settings.get": this.#settingsGet,
      "settings.set": this.#settingsSet,
      "events.replay": this.#eventsReplay,
      "usage.get": this.#usageGet,
      "events.subscribe": this.#eventsSubscribe,
      "events.unsubscribe": this.#eventsUnsubscribe,
      "token.create": this.#tokenCreate,
      "inbox.get": this.#inboxGet,
      "token.list": this.#tokenList,
      "token.revoke": this.#tokenRevoke,
      "worker.list": this.#workerList,
      "worker.drain": this.#workerDrain,
      "worker.undrain": this.#workerUndrain,
      "worker.remove": this.#workerRemove,
      "worker.update": this.#workerUpdate,
      "alerts.test": this.#alertsTest,
      "daemon.restart": this.#daemonRestart,
      "daemon.update": this.#daemonUpdate,
      "update.status": this.#updateStatus,
      "update.pause": this.#updatePause,
      "update.resume": this.#updateResume,
      "update.now": this.#updateNow,
      "worker.install-component": this.#workerInstallComponent,
      "baseline.save": this.#baselineSave,
      "baseline.list": this.#baselineList,
      "baseline.remove": this.#baselineRemove,
      "lease.list": this.#leaseList,
      "lease.get": this.#leaseGet,
      "list.get": this.#listGet,
      "identity.get": identityGet,

      "nuke.run": unsupportedByDesign("nuke.run"),
      "cleanup.run": unsupportedByDesign("cleanup.run"),
      "warm.forget": unsupportedByDesign("warm.forget"),
      "driver.passthrough": unsupportedByDesign("driver.passthrough"),
      "component.install": (input: { platform: string; version: string }) => {
        throw new DispatchError(
          "UNSUPPORTED_IN_GATEWAY_MODE",
          "component.install installs on one machine; on a gateway, name the workers to install on " +
            `(simlock --gateway component install ${input.platform} ${input.version} --worker <id>, or --all-workers)`,
          { operation: "component.install" },
        );
      },
      "seed.make": unsupportedByDesign(
        "seed.make",
        "seed acts on one machine's devices; run it against a worker",
      ),
      "component.available": unsupportedByDesign(
        "component.available",
        "component list --available lists what one machine can install; run it against a worker",
      ),
      "component.list": unsupportedByDesign(
        "component.list",
        "component.list lists one machine's components; run it against a worker",
      ),
      "component.remove": unsupportedByDesign(
        "component.remove",
        "component.remove removes a component from one machine; run it against a worker",
      ),
      "device.add": unsupportedByDesign(
        "device.add",
        "device.add enrols a device plugged into one machine; run it on the worker the device is plugged into",
      ),
      "device.tag": unsupportedByDesign(
        "device.tag",
        "device.tag sets the tags of a device plugged into one machine; run it on the worker the device is plugged into",
      ),
      "device.attached": unsupportedByDesign(
        "device.attached",
        "device.attached lists the phones plugged into one machine; run it on the worker they are plugged into",
      ),
      "device.remove": unsupportedByDesign(
        "device.remove",
        "device.remove unenrols a device plugged into one machine; run it on the worker the device is plugged into",
      ),

      "lease.request": this.#leaseRequest,
      "lease.renew": this.#leaseRenew,
      "lease.release": this.#leaseRelease,
      "lease.handover": this.#leaseHandover,
      "lease.cancel": this.#leaseCancel,
      "lease.release-all": this.#leaseReleaseAll,
      "lease.release-run": this.#leaseReleaseRun,
      "device.exec": this.#deviceExec,
      "device.rotate": this.#deviceRotate,
      "relay.request": relayRefused,
      "relay.cancel": relayRefused,
      "update.hold": () => {
        throw new DispatchError("FORBIDDEN", "A gateway holds no lease admission of its own");
      },
      // why: "daemon.stop" is absent for the same reason it is absent from the worker's table: the
      // transport intercepts it ahead of any dispatch (ADR 0003 §6's frozen exception).
    };
  }

  dispose(): void {
    void this.#usage.stop();
  }

  dispatch<Op extends OperationName>(
    operation: Op,
    rawInput: unknown,
    session: DispatchSession,
  ): Promise<z.infer<(typeof OPERATIONS)[Op]["output"]>> {
    return runDispatch(operation, rawInput, session, {
      handlers: this.#handlers,
      authorizeLookups: {
        leaseRequesterId: (id) => this.options.coordinator.leaseRequesterId(id),
        ownerId: (id) => this.options.coordinator.ownerId(id),
        pendingRequestOwner: (id, platform) =>
          this.options.coordinator.pendingRequestOwner(id, platform),
      },
      awaitReady: () => this.options.awaitReady(),
      ...(this.options.liveLeases === undefined ? {} : { liveLeases: this.options.liveLeases }),
      onOutputMismatch: (operationName, issues) => {
        this.#logger.error("Operation output failed contract validation", {
          operation: operationName,
          issues,
        });
      },
      observe: {
        clock: this.options.clock,
        logger: this.#dispatchLogger,
        codeOf: (error) => this.options.errorCode?.(error) ?? "INTERNAL",
      },
    });
  }

  #statusGet: Handler<"status.get"> = (_input, session) => {
    const consoleUrl = consoleUrlField(this.options.config.http);
    const load = this.options.load?.();
    const loadField = load === undefined ? {} : { load };
    const history = this.options.eventHistory.status();
    if (this.options.health() === "starting") {
      return {
        daemon: {
          health: "starting",
          mode: "gateway",
          version: this.options.version,
          ...this.options.update.state(),
          ...consoleUrl,
        },
        history,
        host: this.options.host,
        ...loadField,
      };
    }
    const status = aggregateStatus(this.options.workers.views(), {
      health: this.options.health(),
      version: this.options.version,
      latestVersion: this.options.latestVersion(),
      progress: this.options.update.state(),
      ...(this.options.autoUpdate === undefined ? {} : { autoUpdate: this.options.autoUpdate() }),
      host: this.options.host,
      ...(load === undefined ? {} : { load }),
      physicalQueueDepth: this.options.coordinator.physicalQueueDepth,
      queueDepth: this.options.coordinator.queueDepth,
      waiting: [...this.options.coordinator.waitingRequests()],
      leaseIndex: this.options.leaseIndex,
    });
    const answer = { ...status, daemon: { ...status.daemon, ...consoleUrl }, history };
    if (readsEveryLease(session.role)) return answer;
    const { principal } = session;
    return withoutQuarantineMessages({
      ...answer,
      // why: a worker's view repeats its admin-read leases and waiting requests, other principals' included.
      workers: answer.workers?.map(({ leases: _leases, ...worker }) => ({
        ...worker,
        waiting: [],
      })),
      leases: this.#ownedFleetLeases(principal),
      // why: a waiting entry carries no owner, so the fleet queue's recorded owner of its requester on that row's platform decides.
      waiting: (answer.waiting ?? []).filter(
        (request) =>
          this.options.coordinator.pendingRequestOwner(
            request.requesterId,
            request.spec.platform,
          ) === principal,
      ),
    });
  };

  #catalogGet: Handler<"catalog.get"> = (input) =>
    aggregateCatalog(this.options.workers.views(), input.platform);

  #configGet: Handler<"config.get"> = (input) =>
    input.showSecrets === true ? this.options.config : redactConfig(this.options.config);

  // why: ADR 0140: it checks the gateway itself and asks no worker.
  #doctorRun: Handler<"doctor.run"> = async (input, session) => {
    if (input.fix === true || input.purgeOrphans === true) {
      throw new DispatchError(
        "UNSUPPORTED_IN_GATEWAY_MODE",
        "doctor --fix and --purge-orphans act on one machine's devices; run them on the worker",
        { operation: "doctor.run" },
      );
    }
    const { config, nodeVersion, tokens } = this.options;
    return {
      findings: await securityFindings({ config, nodeVersion, role: "gateway", tokens }, session),
      sources: [],
    };
  };

  #settingsGet: Handler<"settings.get"> = async () => {
    if (this.options.settings === undefined) {
      throw new DispatchError("INTERNAL", "Settings are unavailable");
    }
    return this.options.settings.get();
  };

  #settingsSet: Handler<"settings.set"> = async (input, session) => {
    if (this.options.settings === undefined) {
      throw new DispatchError("INTERNAL", "Settings are unavailable");
    }
    return this.options.settings.set(input, session);
  };

  #usageGet: Handler<"usage.get"> = (input) => usageAnswer(this.#usage.get(input));

  #eventsReplay: Handler<"events.replay"> = (input) =>
    input.beforeId === undefined && input.limit === undefined
      ? this.options.eventHistory.replay({
          ...(input.sinceTs === undefined ? {} : { sinceTs: input.sinceTs }),
          ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
        })
      : eventsPageAnswer(
          this.options.eventHistory.replayPage({
            ...(input.beforeId === undefined ? {} : { beforeId: input.beforeId }),
            limit: input.limit ?? EVENTS_PAGE_DEFAULT,
            ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
          }),
        );

  #eventsSubscribe: Handler<"events.subscribe"> = (_input, session) => {
    const subscriptionId = session.manageEventSubscription(true);
    if (subscriptionId === undefined) {
      throw new DispatchError("INTERNAL", "Transport did not provide a subscription id");
    }
    return { subscribed: true, subscriptionId };
  };

  #eventsUnsubscribe: Handler<"events.unsubscribe"> = (_input, session) => {
    session.manageEventSubscription(false);
    return { subscribed: false };
  };

  #tokenCreate: Handler<"token.create"> = async (input, session) => {
    const { record, secret } = await this.#requireTokens().create(
      input.role,
      input.label,
      input.expiresInMs,
    );
    this.#credentialEvents.tokenCreated(record, session);
    return { secret, token: record };
  };

  #tokenList: Handler<"token.list"> = async () => ({ tokens: await this.#requireTokens().list() });

  #tokenRevoke: Handler<"token.revoke"> = async (input, session) => {
    const revoked = await this.#requireTokens().revoke(input.id);
    if (revoked === undefined) return { revoked: false };
    this.#credentialEvents.tokenRevoked(revoked, session);
    this.options.closeConnectionsForToken?.(input.id);
    await this.options.closeUplinksForToken?.(input.id);
    return { revoked: true };
  };

  // why: the rules read what `worker.list`, `lease.list`, `list.get` and `token.list` serve an admin, so
  // the Inbox never disagrees with the pages that list the same things; a token store that is
  // unavailable leaves holders named by their ids, as the console did with no tokens.
  #inboxGet: Handler<"inbox.get"> = async () => {
    const tokens = await Promise.resolve()
      .then(() => this.#requireTokens().list())
      .catch(() => []);
    return {
      items: [
        ...inboxItems(this.options.workers.views(), {
          leases: this.#fleetLeases(),
          now: this.options.clock.now(),
          requests: this.#fleetWaiting(),
          tokens,
          updateHalt: this.options.updateControl?.status().autoUpdate.halted,
        }),
      ],
    };
  };

  #workerList: Handler<"worker.list"> = () => ({
    workers: this.options.workers.views().map((view) => ({ ...view, held: view.held === true })),
  });

  #workerDrain: Handler<"worker.drain"> = async (input) => {
    await this.#setDrainedAndTell(input.workerId, true);
    return { drained: true, workerId: input.workerId };
  };

  #workerUndrain: Handler<"worker.undrain"> = async (input) => {
    await this.#setDrainedAndTell(input.workerId, false);
    return { drained: false, workerId: input.workerId };
  };

  // why: ADR 0122 §3: the answer comes after the worker's, so a settle check right after it finds the worker told; the wait ends 5 s after the record changed and never fails the command, since the drain already holds here.
  async #setDrainedAndTell(workerId: string, drained: boolean): Promise<void> {
    await this.options.workers.setDrained(workerId, drained);
    const told = this.options.directory.target(workerId)?.tellDrained();
    if (told === undefined) return;
    await new Promise<void>((resolve) => {
      const timer = this.options.clock.setTimer(DRAIN_TELL_BOUND_MS, resolve);
      void told.then(() => {
        this.options.clock.cancel(timer);
        resolve();
      });
    });
  }

  #daemonRestart: Handler<"daemon.restart"> = async () => {
    await this.options.update.restart();
    return { restarting: true };
  };

  #daemonUpdate: Handler<"daemon.update"> = async (input) => ({
    ...(await this.options.update.request(input)),
    health: this.options.health(),
    version: this.options.version,
  });

  #updateControl(): UpdateControl {
    const control = this.options.updateControl;
    if (control === undefined) {
      throw new DispatchError("INTERNAL", "Automatic updates are unavailable");
    }
    return control;
  }

  #updateStatus: Handler<"update.status"> = async () => this.#updateControl().status();

  #updatePause: Handler<"update.pause"> = () => runUpdateCall(this.#updateControl(), "pause");

  #updateResume: Handler<"update.resume"> = () => runUpdateCall(this.#updateControl(), "resume");

  #updateNow: Handler<"update.now"> = () => runUpdateCall(this.#updateControl(), "now");

  #workerUpdate: Handler<"worker.update"> = async (input) => {
    const { client, target } = this.#connectedWorker(input.workerId);
    const { allowDowngrade, workerId, ...request } = input;
    let waiting = true;
    const updated = async () => {
      const checked = await checkDowngrade(
        request,
        allowDowngrade,
        () => client.updateDaemon({ query: true }),
        WORKER_DOWNGRADE_REMEDY,
      );
      if ("refusal" in checked) throw new DispatchError("UPDATE_DOWNGRADE", checked.refusal);
      // why: the caller was told that the worker did not answer, so no update may start after that.
      if (!waiting) throw new DispatchError("WORKER_NOT_CONNECTED", "The caller gave up");
      return client.updateDaemon(checked.request);
    };
    const answer = await this.#withinUplinkBound(
      updated().catch((error: unknown) => {
        throw relayedUpdateError(error, workerId);
      }),
      workerId,
    ).finally(() => (waiting = false));
    this.options.workers.refreshUpdate(workerId, answer);
    await target.refresh();
    return { ...answer, workerId };
  };

  // why: `worker.update` and `baseline.remove` name one worker: no view is `UNKNOWN_WORKER`, no live link `WORKER_NOT_CONNECTED`.
  #connectedWorker(workerId: string): {
    readonly client: GatewayWorkerClient;
    readonly target: WorkerDispatchTarget;
  } {
    const view = this.options.workers.view(workerId);
    if (view === undefined) {
      throw new DispatchError("UNKNOWN_WORKER", `Unknown worker: ${workerId}`, { workerId });
    }
    const target = this.options.directory.target(workerId);
    const client = liveClient(target);
    if (view.connection === "disconnected" || client === undefined || target === undefined) {
      throw new DispatchError("WORKER_NOT_CONNECTED", `worker ${workerId} is not connected`, {
        workerId,
      });
    }
    return { client, target };
  }

  // why: above the worker's own npm `view` and `root -g` (30 s each); at the limit the view catches up on the next read.
  #withinUplinkBound<Value>(call: Promise<Value>, workerId: string): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      const timer = this.options.clock.setTimer(UPDATE_UPLINK_BOUND_MS, () => {
        reject(
          new DispatchError(
            "WORKER_NOT_CONNECTED",
            `worker ${workerId} did not answer within 90 s; check simlock --gateway worker list`,
            { workerId },
          ),
        );
      });
      call.then(
        (value) => {
          this.options.clock.cancel(timer);
          resolve(value);
        },
        (error: unknown) => {
          this.options.clock.cancel(timer);
          reject(error);
        },
      );
    });
  }

  #alertsTest: Handler<"alerts.test"> = async (input) => {
    const { destination } = input;
    const result = (await this.options.testDestination?.(destination)) ?? UNKNOWN_DESTINATION;
    if (result.ok) return { destination, status: result.status };
    throw alertTestError(destination, result);
  };

  #workerRemove: Handler<"worker.remove"> = async (input) => ({
    removed: await this.options.workers.remove(input.workerId),
    workerId: input.workerId,
  });

  #workerInstallComponent: Handler<"worker.install-component"> = (input, session) =>
    relayComponentInstall(
      {
        clock: this.options.clock,
        directory: this.options.directory,
        views: this.options.workers,
      },
      input,
      { onAsking: session.onStarted, onProgress: session.onComponentProgress },
    );

  /**
   * why: ADR 0005 §14/§20: a non-admin session sees only the fleet leases *it* owns -- resolved
   * through the lease index by `ownerId`, never by scanning every worker's raw leases and
   * comparing `ownerId` to `session.principal` directly. That comparison would let an agent
   * token on the gateway that happens to name itself the same as some worker's own local agent
   * see that machine's local lease (`session.principal` is client-chosen and unverified, per
   * `daemon/server.ts`'s `hello` handling) -- the index only ever holds leases this gateway
   * itself issued, so it cannot produce that collision. An admin session sees the whole fleet,
   * which is what `GET /v1/leases` is for.
   */
  #leaseList: Handler<"lease.list"> = (_input, session) => {
    const leases = readsEveryLease(session.role)
      ? this.#fleetLeases()
      : this.#ownedFleetLeases(session.principal);
    // why: a handover identity's list holds its one lease (ADR 0098 §2).
    const scope = session.scope;
    return {
      leases: scope === undefined ? leases : leases.filter((lease) => lease.id === scope.leaseId),
    };
  };

  // why: the one place a gateway lease record gets `workerLeaseId` (the worker's own id), so `lease.list`, `lease.get` and `list.get kind=leases` agree and `status.get` (which calls `project` directly) does not carry it.
  #fleetLease<Lease extends { readonly id: string; readonly requesterId: string }>(
    raw: Lease,
    view: { readonly id: string; readonly label?: string | undefined },
  ) {
    return {
      ...this.options.leaseIndex.project(raw, view.id, view.label),
      workerLeaseId: raw.id,
    };
  }

  // why: finds the record `lease.list` would hold for this session without building the list -- a gateway-issued lease through the index (its owner, a viewer, or an admin), a worker's own local lease for a viewer or admin only, by a raw id the index does not rename.
  #leaseGet: Handler<"lease.get"> = (input, session) => {
    const seesAll = readsEveryLease(session.role);
    const entry = this.options.leaseIndex.resolve(input.leaseId);
    const lease =
      entry === undefined
        ? seesAll
          ? this.#localLease(input.leaseId)
          : undefined
        : seesAll || entry.ownerId === session.principal
          ? this.#issuedLease(entry)
          : undefined;
    if (lease === undefined) {
      throw new DispatchError("UNKNOWN_LEASE", `Unknown lease: ${input.leaseId}`, {
        leaseId: input.leaseId,
      });
    }
    return { lease };
  };

  #issuedLease(entry: { readonly workerId: string; readonly workerLeaseId: string }) {
    const view = this.options.workers.view(entry.workerId);
    const raw = view?.leases?.find((lease) => lease.id === entry.workerLeaseId);
    return view === undefined || raw === undefined ? undefined : this.#fleetLease(raw, view);
  }

  #localLease(leaseId: string) {
    for (const view of this.options.workers.views()) {
      const raw = view.leases?.find((lease) => lease.id === leaseId);
      if (
        raw !== undefined &&
        this.options.leaseIndex.findByWorkerLease(view.id, raw.id) === undefined
      ) {
        return this.#fleetLease(raw, view);
      }
    }
    return undefined;
  }

  #ownedFleetLeases(ownerId: string) {
    const leases = [];
    for (const entry of this.options.leaseIndex.all()) {
      if (entry.ownerId !== ownerId) continue;
      const view = this.options.workers.view(entry.workerId);
      const raw = view?.leases?.find((lease) => lease.id === entry.workerLeaseId);
      if (view === undefined || raw === undefined) continue;
      leases.push(this.#fleetLease(raw, view));
    }
    return leases;
  }

  /**
   * why: The admin inspection of the fleet. `devices` and `leases` are the aggregate with
   * `workerId`; `rules` is empty, because cleanup rules are a machine's own configuration and a
   * gateway runs no reaper (ADR 0005 §2) -- an empty list says "this endpoint has none", which
   * is true, where a refusal would suggest the question was wrong.
   */
  #listGet: Handler<"list.get"> = (input) => {
    switch (input.kind) {
      case "leases":
        return this.#fleetLeases();
      case "rules":
        return [];
      case "requests":
        return this.#fleetWaiting();
      case "devices":
      case undefined:
        return this.options.workers
          .views()
          .flatMap((view) =>
            (view.devices ?? []).map((device) => ({ ...device, workerId: view.id })),
          );
    }
  };

  /**
   * why: The fleet queue's requests, then each worker's own queue, each of those with its `workerId`.
   * A worker lists a request this gateway sent it under the gateway's own requester id (ADR 0005
   * §27); the gateway already lists that request, so the worker's copy is left out.
   */
  #fleetWaiting() {
    const { leaseIndex } = this.options;
    const onWorkers = this.options.workers
      .views()
      .flatMap((view) =>
        (view.waiting ?? [])
          .filter((request) => !leaseIndex.isGatewayRequester(request.requesterId))
          .map(({ workers: _workers, ...request }) => ({ ...request, workerId: view.id })),
      );
    return [...this.options.coordinator.waitingRequests(), ...onWorkers];
  }

  #fleetLeases() {
    return this.options.workers
      .views()
      .flatMap((view) => (view.leases ?? []).map((lease) => this.#fleetLease(lease, view)));
  }

  /**
   * why: ADR 0005 §15: "the gateway's `lease.defaultTtlMs` fills in a request that names no `ttlMs`
   * and its `lease.maxTtlMs` caps what its own clients may ask for, both before anything is
   * dispatched". `owner` (§27a, narrowed round 3 review H3) is read only from `session.
   * isGatewayUplink` -- never merely `role === "admin"`, which HTTP's `operator` token also maps
   * onto (`dispatcher-session.ts`), the same over-wide gate `daemon/dispatcher-leases.ts`'s
   * `leaseRequest` used to share with this one.
   *
   * Unlike the worker, nothing ever forwards *into* a gateway's own front door the way this
   * gateway forwards into a worker -- there is no "gateway of gateways" in ADR 0005, so no
   * session reaching this handler is ever the uplink `isGatewayUplink` identifies (that flag is
   * stamped only on a worker's own `DaemonServer#acceptUplink` connection, never on a gateway's).
   * The practical effect is what the user's decision asked for stated plainly: `owner` is
   * unconditionally `FORBIDDEN` here, admin included -- a fleet client's own principal
   * (`session.principal`, the default below) is already the correct, un-spoofable owner for
   * anything this gateway itself issues.
   */
  // fallow-ignore-next-line complexity -- one transaction, moved verbatim from the worker's own #leaseRequest shape.
  #leaseRequest: Handler<"lease.request"> = async (input, session) => {
    this.#requireTtlWithinCap(input.ttlMs);
    if (input.owner !== undefined && session.isGatewayUplink !== true) {
      throw new DispatchError(
        "FORBIDDEN",
        "Only the gateway's own uplink session may set lease.request's `owner` field",
      );
    }
    if (input.fleetRequestId !== undefined) {
      throw new DispatchError(
        "FORBIDDEN",
        "A gateway does not accept lease.request's `fleetRequestId` field: only a gateway sets it, on its own dispatch to a worker",
      );
    }
    return this.options.coordinator.request(
      // why: Forwarded as it arrived (ADR 0007 §2): the gateway has no default mode of its own, and
      // relays an image tag unread.
      requestedDevice(input),
      {
        // why: the gateway reads `allowDownload` for its own download policy (ADR 0115) and never forwards it: every dispatch to a worker says `false` (ADR 0009 §3).
        ...(input.allowDownload === undefined ? {} : { allowDownload: input.allowDownload }),
        // why: ADR 0074 §1: the admission command reads the request as the caller sent it, without what is not the device's ask.
        admissionRequest: withoutCallerIdentity(input),
        ...(input.metadata === undefined ? {} : { admissionMetadata: input.metadata }),
        noWait: input.noWait ?? false,
        ownerId: input.owner ?? session.principal,
        requesterId: input.requesterId ?? principalAsRequester(session.principal),
        ...(session.onProgress === undefined ? {} : { onProgress: session.onProgress }),
        ...(session.onRequestAdmitted === undefined
          ? {}
          : { onAdmitted: session.onRequestAdmitted }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.leaseId === undefined ? {} : { leaseId: input.leaseId }),
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.requires === undefined ? {} : { requires: input.requires }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        // why: Always explicit past this point (§15): a request that named none is filled in here,
        // before dispatch, rather than left for whichever worker happens to grant it to default
        // on its own -- which could differ fleet to fleet.
        ttlMs: input.ttlMs ?? this.options.config.lease.defaultTtlMs,
      },
    );
  };

  #leaseCancel: Handler<"lease.cancel"> = async (input, session) => {
    const requesterId = input.requesterId ?? session.principal;
    const result = await this.options.coordinator.cancelPending(requesterId, input.platform);
    return { result };
  };

  #leaseRenew: Handler<"lease.renew"> = async (input) => {
    this.#requireTtlWithinCap(input.ttlMs);
    return this.options.coordinator.renew(input.leaseId, input.ttlMs);
  };

  // why: the gateway's handover credentials are its own (ADR 0098 §5); the worker never sees one.
  #leaseHandover: Handler<"lease.handover"> = async (input, session) => {
    const entry = this.options.leaseIndex.resolve(input.leaseId);
    if (entry === undefined) {
      throw new DispatchError("UNKNOWN_LEASE", `Unknown lease: ${input.leaseId}`, {
        leaseId: input.leaseId,
      });
    }
    if (this.options.handovers === undefined) {
      throw new DispatchError("INTERNAL", "Handover store is unavailable");
    }
    const { record, secret } = await this.options.handovers.create({
      leaseId: entry.gatewayLeaseId,
      grantedAt: entry.grantedAt,
      ownerId: entry.ownerId,
    });
    this.#credentialEvents.handoverCreated(record, session);
    return {
      secret,
      handover: { id: record.id, leaseId: record.leaseId, createdAt: record.createdAt },
    };
  };

  #leaseRelease: Handler<"lease.release"> = async (input) => {
    await this.options.coordinator.release(input.leaseId);
    return { leaseId: input.leaseId };
  };

  #baselineSave: Handler<"baseline.save"> = async (input) =>
    this.options.coordinator.saveBaseline(input.leaseId, {
      name: input.name,
      ...(input.note === undefined ? {} : { note: input.note }),
    });

  /** why: from the views, so a disconnected worker's last baselines are listed and no worker is called. */
  #baselineList: Handler<"baseline.list"> = async () => ({
    baselines: this.options.workers
      .views()
      .flatMap((view) =>
        (view.baselines ?? []).map((baseline) => ({ ...baseline, workerId: view.id })),
      ),
  });

  #baselineRemove: Handler<"baseline.remove"> = async (input) => {
    const { workerId, ...request } = input;
    if (workerId === undefined) {
      throw new DispatchError(
        "BAD_REQUEST",
        "baseline.remove on a gateway needs the worker that holds the baseline: pass --worker <id>",
      );
    }
    const { client, target } = this.#connectedWorker(workerId);
    const removed = await client.removeBaseline(request).catch((error: unknown) => {
      throw relayedUpdateError(error, workerId);
    });
    await target.refresh({ includeCatalog: true });
    return removed;
  };

  #leaseReleaseAll: Handler<"lease.release-all"> = async () => {
    const leaseIds = await this.options.coordinator.releaseAll();
    return { leaseIds: [...leaseIds] };
  };

  #leaseReleaseRun: Handler<"lease.release-run"> = async (input, session) => {
    const released = await this.options.coordinator.releaseRun(
      input.runId,
      session.role === "admin" ? undefined : session.principal,
    );
    return { leaseIds: [...released.leaseIds], requestIds: [...released.requestIds] };
  };

  #deviceRotate: Handler<"device.rotate"> = async (input, session) =>
    this.options.coordinator.rotate(
      { leaseId: input.leaseId, orientation: input.orientation },
      session,
    );

  #deviceExec: Handler<"device.exec"> = async (input, session) =>
    this.options.coordinator.exec(
      {
        leaseId: input.leaseId,
        tool: input.tool,
        args: input.args,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.stdinFile === undefined ? {} : { stdinFile: input.stdinFile }),
        ...(input.output === undefined ? {} : { output: input.output }),
      },
      session,
    );

  /**
   * why: ADR §15/§4's cap, applied identically to a request and a renew. Lives here rather than in
   * the contract schema for the same reason the worker's own copy does: `lease.maxTtlMs` is a
   * daemon config value the contract module cannot see.
   */
  #requireTtlWithinCap(ttlMs: number | undefined): void {
    const maxTtlMs = this.options.config.lease.maxTtlMs;
    if (ttlMs !== undefined && ttlMs > maxTtlMs) {
      throw new DispatchError(
        "BAD_REQUEST",
        `ttlMs ${String(ttlMs)} exceeds lease.maxTtlMs (${String(maxTtlMs)})`,
      );
    }
  }

  #requireTokens(): TokenOperations {
    if (this.options.tokens === undefined) {
      throw new DispatchError("INTERNAL", "Token store is unavailable");
    }
    return this.options.tokens;
  }
}

function unsupportedByDesign(
  operation: OperationName,
  message = `${operation} acts on one machine's devices; run it against a worker`,
): ErasedHandler {
  return () => {
    throw new DispatchError("UNSUPPORTED_IN_GATEWAY_MODE", message, { operation });
  };
}

// why: relays run from a gateway to its workers, so a gateway's own front door has none.
function relayRefused(): never {
  throw new DispatchError("FORBIDDEN", "A gateway does not accept relay operations");
}

// why: a worker's refusal keeps its code and message so HTTP and the CLI answer it as the worker would (409, 502); a link that closed under the call
// never answered, so it is WORKER_NOT_CONNECTED like the 90 s limit.
function relayedUpdateError(error: unknown, workerId: string): unknown {
  if (!isSimlockError(error)) return error;
  if (isUplinkLost(error)) {
    return new DispatchError("WORKER_NOT_CONNECTED", `worker ${workerId} is not connected`, {
      workerId,
    });
  }
  return new DispatchError(error.code, error.message, error.details);
}

/** why: the admission command is told who asks in its own fields, so `request` leaves out `requesterId`, `idempotencyKey` and `metadata`. */
function withoutCallerIdentity(input: object): Record<string, unknown> {
  const {
    idempotencyKey: _key,
    metadata: _metadata,
    requesterId: _requester,
    ...request
  } = input as Record<string, unknown>;
  return request;
}
