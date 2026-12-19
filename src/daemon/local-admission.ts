import { admissionDeniedError, admissionFailedError } from "../contract/errors/index.js";
import {
  type AdmissionDecision,
  askAdmission,
  DispatchError,
  withoutCallerIdentity,
} from "../dispatch/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { DispatcherOptions } from "./dispatcher-options.js";

/** why: a request whose admission command runs: `lease.cancel` ends it by aborting `controller`, as a gateway's does (ADR 0074 §1). */
interface AskingRequest {
  readonly requesterId: string;
  readonly platform: string;
  readonly controller: AbortController;
}

/** why: a refusal is leasing's to give, after its replay check, so a copy of a request stored while the command ran is answered from the stored request (ADR 0091 §3). */
export type LocalAdmissionAnswer =
  | { readonly priority: number }
  | { readonly refusal: DispatchError };

/**
 * why: ADR 0129: a worker asks its operator's admission command about each new local request, as a
 * gateway does (ADR 0074 §1), and the answer is the request's priority in the worker's queue. A
 * request from the gateway's uplink was ranked by the gateway and is not asked again. It fails
 * closed: no answer refuses the request.
 */
export class LocalAdmission {
  readonly #asking = new Set<AskingRequest>();

  constructor(
    private readonly options: Pick<DispatcherOptions, "config" | "logger" | "processRunner">,
  ) {}

  async ask(
    input: {
      readonly platform: string;
      readonly metadata?: Readonly<Record<string, string>> | undefined;
    },
    caller: { readonly principal: string; readonly requesterId: string; readonly uplink: boolean },
  ): Promise<LocalAdmissionAnswer> {
    const { command, timeoutMs } = this.options.config.lease.admission;
    if (command === undefined || caller.uplink) return { priority: 0 };
    const runner = this.options.processRunner;
    if (runner === undefined) return refused({ kind: "fail", cause: "no process runner" });
    const asking: AskingRequest = {
      controller: new AbortController(),
      platform: input.platform,
      requesterId: caller.requesterId,
    };
    this.#asking.add(asking);
    let decision: AdmissionDecision | undefined;
    try {
      // why: the caller is answered at once; the runner kills the command on its own time.
      decision = await Promise.race([
        askAdmission(
          { command, runner, timeoutMs },
          {
            metadata: input.metadata ?? {},
            platform: input.platform,
            principal: caller.principal,
            request: withoutCallerIdentity(input),
            requesterId: caller.requesterId,
          },
          this.options.logger ?? new NoopLogger(),
          asking.controller.signal,
        ),
        new Promise<undefined>((resolve) =>
          asking.controller.signal.addEventListener("abort", () => resolve(undefined), {
            once: true,
          }),
        ),
      ]);
    } finally {
      this.#asking.delete(asking);
    }
    // why: a cancel that lands as the command answers still ends the request, since `cancel` already answered `cancelled`.
    if (asking.controller.signal.aborted || decision === undefined) {
      return {
        refusal: new DispatchError("CANCELLED", "Lease request cancelled while it was admitted"),
      };
    }
    return decision.kind === "priority" ? { priority: decision.priority } : refused(decision);
  }

  /** why: `lease.cancel` for a request whose command still runs: nothing is stored yet, so it ends the command and the request answers CANCELLED. */
  cancel(requesterId: string, platform?: string): boolean {
    for (const asking of this.#asking) {
      if (
        asking.requesterId === requesterId &&
        (platform === undefined || asking.platform === platform)
      ) {
        asking.controller.abort();
        return true;
      }
    }
    return false;
  }
}

function refused(
  decision: Exclude<AdmissionDecision, { readonly kind: "priority" }>,
): LocalAdmissionAnswer {
  const refusal =
    decision.kind === "deny"
      ? admissionDeniedError(decision.reason)
      : admissionFailedError(decision.cause);
  return { refusal: new DispatchError(refusal.code, refusal.message, refusal.details) };
}
