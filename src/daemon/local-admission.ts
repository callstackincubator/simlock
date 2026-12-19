import { admissionDeniedError, admissionFailedError } from "../contract/errors/index.js";
import { askAdmission, DispatchError, withoutCallerIdentity } from "../dispatch/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { DispatcherOptions } from "./dispatcher-options.js";

/**
 * why: ADR 0129: a worker asks its operator's admission command about each new local request, as a
 * gateway does (ADR 0074 §1), and the answer is the request's priority in the worker's queue. A
 * request from the gateway's uplink was ranked by the gateway and is not asked again. It fails
 * closed: no answer refuses the request.
 */
export async function localAdmissionPriority(
  options: Pick<DispatcherOptions, "config" | "logger" | "processRunner">,
  input: {
    readonly platform: string;
    readonly metadata?: Readonly<Record<string, string>> | undefined;
  },
  caller: { readonly principal: string; readonly requesterId: string; readonly uplink: boolean },
): Promise<number> {
  const { command, timeoutMs } = options.config.lease.admission;
  if (command === undefined || caller.uplink) return 0;
  const runner = options.processRunner;
  if (runner === undefined) {
    const refusal = admissionFailedError("no process runner");
    throw new DispatchError(refusal.code, refusal.message, refusal.details);
  }
  const decision = await askAdmission(
    { command, runner, timeoutMs },
    {
      metadata: input.metadata ?? {},
      platform: input.platform,
      principal: caller.principal,
      request: withoutCallerIdentity(input),
      requesterId: caller.requesterId,
    },
    options.logger ?? new NoopLogger(),
    new AbortController().signal,
  );
  if (decision.kind === "priority") return decision.priority;
  const refusal =
    decision.kind === "deny"
      ? admissionDeniedError(decision.reason)
      : admissionFailedError(decision.cause);
  throw new DispatchError(refusal.code, refusal.message, refusal.details);
}
