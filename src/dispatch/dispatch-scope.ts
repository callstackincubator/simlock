import type { OperationName } from "../contract/operations/index.js";

// why: a handover credential reaches only what its one lease needs (ADR 0098 §2), so an operation nobody listed here stays refused.
const SCOPED_OPERATIONS: ReadonlySet<OperationName> = new Set([
  "lease.get",
  "lease.renew",
  "lease.release",
  "device.rotate",
  "lease.list",
  "identity.get",
]);

export function scopeRefusal(
  operation: OperationName,
  input: unknown,
  scope: { readonly leaseId: string },
): string | undefined {
  if (!SCOPED_OPERATIONS.has(operation)) {
    return `A handover credential cannot call ${operation}`;
  }
  const leaseId = (input as { leaseId?: unknown }).leaseId;
  if (typeof leaseId === "string" && leaseId !== scope.leaseId) {
    return `A handover credential reaches only lease ${scope.leaseId}`;
  }
  return undefined;
}
