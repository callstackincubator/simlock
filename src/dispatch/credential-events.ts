import type { EventBus, EventMap } from "../bus/index.js";
import type { DispatchSession } from "./dispatch.js";

interface MadeToken {
  readonly id: string;
  readonly role: EventMap["token.created"]["role"];
  readonly label?: string;
  readonly expiresAt?: number;
}

/**
 * why: a worker and a gateway each keep their own tokens and handovers and announce them alike. The
 * store's record carries the secret's hash, so each payload names its fields one by one, here only.
 */
export class CredentialEvents {
  constructor(
    private readonly bus: Pick<EventBus, "emit">,
    private readonly module: string,
  ) {}

  tokenCreated(token: MadeToken, session: Pick<DispatchSession, "principal">): void {
    this.bus.emit(
      "token.created",
      {
        tokenId: token.id,
        role: token.role,
        ...(token.label === undefined ? {} : { label: token.label }),
        ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
        requesterId: session.principal,
      },
      this.module,
    );
  }

  tokenRevoked(token: MadeToken, session: Pick<DispatchSession, "principal">): void {
    this.bus.emit(
      "token.revoked",
      {
        tokenId: token.id,
        role: token.role,
        ...(token.label === undefined ? {} : { label: token.label }),
        requesterId: session.principal,
      },
      this.module,
    );
  }

  handoverCreated(
    handover: { readonly id: string; readonly leaseId: string },
    session: Pick<DispatchSession, "principal">,
  ): void {
    this.bus.emit(
      "lease.handover-created",
      {
        leaseId: handover.leaseId,
        handoverId: handover.id,
        requesterId: session.principal,
      },
      this.module,
    );
  }
}
