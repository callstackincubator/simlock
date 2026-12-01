import type { Identity } from "../../auth/index.js";
import type { FrontContext } from "./context.js";
import { FrontMap } from "./front-map.js";

type Scope = NonNullable<Identity["scope"]>;

// why: what a call under a handover identity is held to: the one simlock lease, the owner's own map (which it never reads for an entry), and the agent-device lease id the open made once it did.
export interface ScopedView {
  readonly leaseId: string;
  readonly ownerMap: FrontMap;
  agentDeviceLeaseId?: string;
}

// why: S3, one entry per attached lease: its state, and a map of its own so the owner's entries are never read or marked ended by a scoped call.
export class Attachment {
  state: "opening" | "open" = "opening";
  agentDeviceLeaseId: string | undefined;
  readonly map: FrontMap;
  readonly context: FrontContext;
  readonly scoped: ScopedView;

  constructor(base: FrontContext, scope: Scope) {
    this.map = new FrontMap(base.clock);
    this.scoped = { leaseId: scope.leaseId, ownerMap: (base.scoped as ScopedView).ownerMap };
    this.context = { ...base, map: this.map, scoped: this.scoped };
  }

  open(agentDeviceLeaseId: string): void {
    this.state = "open";
    this.agentDeviceLeaseId = agentDeviceLeaseId;
    this.scoped.agentDeviceLeaseId = agentDeviceLeaseId;
  }
}

function keyOf(leaseId: string, grantedAt: number): string {
  return `${leaseId}@${String(grantedAt)}`;
}

export class AttachedMap {
  readonly #attachments = new Map<string, Attachment>();

  get(scope: Scope): Attachment | undefined {
    return this.#attachments.get(keyOf(scope.leaseId, scope.grantedAt));
  }

  // why: one open at a time per lease, from before the open is forwarded until it settles.
  begin(base: FrontContext, scope: Scope): Attachment | undefined {
    const key = keyOf(scope.leaseId, scope.grantedAt);
    if (this.#attachments.has(key)) return undefined;
    const attachment = new Attachment(base, scope);
    this.#attachments.set(key, attachment);
    return attachment;
  }

  // why: a late reply for an earlier open must not delete the entry a newer open made for the same grant, so only the attachment whose view the caller holds goes.
  drop(scope: Scope, scoped: ScopedView): void {
    const key = keyOf(scope.leaseId, scope.grantedAt);
    if (this.#attachments.get(key)?.scoped === scoped) this.#attachments.delete(key);
  }

  // why: the link says a lease ended, and a lease id can be granted again, so only the grant that ended goes.
  forget(leaseId: string, grantedAt: number): void {
    this.#attachments.delete(keyOf(leaseId, grantedAt));
  }
}
