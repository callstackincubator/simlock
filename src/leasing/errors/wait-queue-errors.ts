import type { Platform } from "../../driver-api/index.js";

export class QueueTimeoutError extends Error {
  constructor(readonly requestId: string) {
    super(`Timed out waiting for a device: ${requestId}`);
    this.name = "QueueTimeoutError";
  }
}

export class RequestCancelledError extends Error {
  constructor(readonly requestId: string) {
    super(`Lease request cancelled: ${requestId}`);
    this.name = "RequestCancelledError";
  }
}

interface RequesterLimitContext {
  readonly limit: number;
  readonly held: number;
  readonly waiting: boolean;
  readonly platform?: Platform;
}

export class RequesterAlreadyLeasedError extends Error {
  constructor(
    readonly requesterId: string,
    readonly existingLeaseId?: string,
    context?: RequesterLimitContext,
  ) {
    super(requesterRefusalMessage(requesterId, existingLeaseId, context));
    this.name = "RequesterAlreadyLeasedError";
  }
}

function requesterRefusalMessage(
  requesterId: string,
  existingLeaseId: string | undefined,
  context: RequesterLimitContext | undefined,
): string {
  if (context?.platform !== undefined) {
    return platformRefusalMessage(requesterId, existingLeaseId, context, context.platform);
  }
  if (context !== undefined && context.limit > 1) {
    if (context.waiting) {
      return `Requester ${requesterId} already has a waiting request; wait for it to be granted or cancel it before requesting another device`;
    }
    return `Requester ${requesterId} already holds ${String(context.held)} leases and lease.maxPerRequester is ${String(context.limit)}; release one (\`simlock release ${String(existingLeaseId)}\`) before requesting another device`;
  }
  return existingLeaseId === undefined
    ? `Requester already has a lease or pending request: ${requesterId}`
    : `Requester ${requesterId} already holds lease ${existingLeaseId}; release it (\`simlock release ${existingLeaseId}\`) before requesting another device`;
}

function platformRefusalMessage(
  requesterId: string,
  existingLeaseId: string | undefined,
  context: RequesterLimitContext,
  platform: Platform,
): string {
  const label = platform === "ios" ? "iOS" : "Android";
  if (context.waiting) {
    return `Requester ${requesterId} already has a waiting ${label} request; wait for it to be granted or cancel it before requesting another ${label} device`;
  }
  const release = `release it (\`simlock release ${String(existingLeaseId)}\`)`;
  if (context.limit === 1) {
    return `Requester ${requesterId} already holds ${label} lease ${String(existingLeaseId)}; ${release} before requesting another ${label} device`;
  }
  return `Requester ${requesterId} already holds ${String(context.held)} ${label} leases and lease.maxPerRequester.${platform} is ${String(context.limit)}; release one (\`simlock release ${String(existingLeaseId)}\`) before requesting another ${label} device`;
}

export class LeaseIdTakenError extends Error {
  constructor(readonly leaseId: string) {
    super(`lease ID ${leaseId} is already in use`);
    this.name = "LeaseIdTakenError";
  }
}

export class ForeignWaiterError extends Error {
  constructor() {
    super("Waiter does not belong to this queue");
    this.name = "ForeignWaiterError";
  }
}
