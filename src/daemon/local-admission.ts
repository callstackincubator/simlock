import { admissionDeniedError, admissionFailedError } from "../contract/errors/index.js";
import { askAdmission, DispatchError, withoutCallerIdentity } from "../dispatch/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { DispatcherOptions } from "./dispatcher-options.js";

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
export async function localAdmission(
  options: Pick<DispatcherOptions, "config" | "logger" | "processRunner">,
  input: {
    readonly platform: string;
    readonly metadata?: Readonly<Record<string, string>> | undefined;
  },
  caller: { readonly principal: string; readonly requesterId: string; readonly uplink: boolean },
): Promise<LocalAdmissionAnswer> {
  const { command, timeoutMs } = options.config.lease.admission;
  if (command === undefined || caller.uplink) return { priority: 0 };
  const runner = options.processRunner;
  if (runner === undefined) return refused(admissionFailedError("no process runner"));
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
  if (decision.kind === "priority") return { priority: decision.priority };
  return refused(
    decision.kind === "deny"
      ? admissionDeniedError(decision.reason)
      : admissionFailedError(decision.cause),
  );
}

function refused(
  refusal: ReturnType<typeof admissionDeniedError | typeof admissionFailedError>,
): LocalAdmissionAnswer {
  return { refusal: new DispatchError(refusal.code, refusal.message, refusal.details) };
}
