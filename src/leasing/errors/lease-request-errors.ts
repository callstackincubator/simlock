export class IdempotencyConflictError extends Error {
  constructor(
    readonly requesterId: string,
    readonly idempotencyKey: string,
  ) {
    super(
      `Idempotency key ${idempotencyKey} was already used by requester ${requesterId} for a different device request, lease ID, run ID, label or required capabilities`,
    );
    this.name = "IdempotencyConflictError";
  }
}

export class LeaseRequestForbiddenError extends Error {
  constructor(readonly requestId: string) {
    super(`Lease request ${requestId} belongs to another principal`);
    this.name = "LeaseRequestForbiddenError";
  }
}

export class ReplayedLeaseRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ReplayedLeaseRequestError";
  }
}
