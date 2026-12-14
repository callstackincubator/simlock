export interface Identity {
  readonly principal: string;
  readonly name: string;
  readonly role: "operator" | "viewer" | "agent";
  readonly via: string;
  readonly expiresAt?: number;
  readonly ambient: boolean;
  readonly signOutUrl?: string;
  // why: set only for a handover credential: the one lease it is held to.
  readonly scope?: {
    readonly leaseId: string;
    readonly handoverId: string;
    readonly grantedAt: number;
  };
}
