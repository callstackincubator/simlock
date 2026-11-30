import type { Identity } from "../../auth/index.js";
import type { Clock } from "../../ports/index.js";

const MAX_PRINCIPALS_PER_REFRESH = 100;

interface DeviceFacts {
  readonly bootTarget?: string;
  readonly platform?: "ios" | "android";
  readonly model?: string;
  readonly name?: string;
  readonly target?: string;
  readonly physical?: boolean;
  // why: a re-allocate after agent-device restarts must keep the lease open after the runner's `close`, as the first allocate asked.
  readonly retainOnClose?: boolean;
  readonly deviceKey?: string;
  // why: set for a lease a handover credential opened agent-device on: the key is agent-device's lease id, and this is the simlock lease every call toward simlock names.
  readonly simlockLeaseId?: string;
  // why: an adopted entry was rebuilt after a gateway restart and has no device key until a call names one.
  readonly adopted?: boolean;
  // why: agent-device's device list was read for this lease's name, so a device it did not name is not asked about again.
  readonly named?: boolean;
  // why: the front allocated this lease again after agent-device forgot it, so no agent-device session holds it and a close names it in no `endedLeases`.
  readonly restored?: boolean;
}

export interface FrontMapEntry extends DeviceFacts {
  readonly identity: Identity;
  readonly address: string;
  readonly ttlMs: number;
  readonly deadline: number;
}

export type EndedBy = "agent" | "simlock";

export interface HeldView extends DeviceFacts {
  readonly identity: Identity;
  readonly address: string;
  readonly ttlMs: number;
  readonly deadline: number;
  readonly endedAt?: number;
  readonly endedBy?: EndedBy;
  readonly releasing?: boolean;
}

export interface ListedLease {
  readonly id: string;
  readonly ttlDeadline: number;
}

interface Held extends Omit<DeviceFacts, "deviceKey" | "name" | "named" | "restored"> {
  deviceKey?: string;
  name?: string;
  named?: boolean;
  restored?: boolean;
  readonly identity: Identity;
  readonly address: string;
  ttlMs: number;
  deadline: number;
  endedAt?: number;
  endedBy?: EndedBy;
  releasing: boolean;
}

// why: an entry a handover identity opened belongs to that handover's one lease and to nobody else the owner's token could be mistaken for; any other identity holds the entries of its own principal.
export function heldBy(entry: HeldView | undefined, identity: Identity): entry is HeldView {
  if (entry === undefined || entry.identity.principal !== identity.principal) return false;
  return identity.scope === undefined || openedUnder(entry, identity.scope);
}

// why: a lease id the owner chose can be granted again, and an entry of the earlier grant must not pass for the new one's.
function openedUnder(
  entry: Pick<HeldView, "identity" | "simlockLeaseId">,
  scope: NonNullable<Identity["scope"]>,
): boolean {
  return (
    entry.simlockLeaseId === scope.leaseId && entry.identity.scope?.grantedAt === scope.grantedAt
  );
}

export class FrontMap {
  readonly #held = new Map<string, Held>();
  readonly #waiting = new Map<string, number>();
  readonly #opening = new Set<string>();

  // why: a handover credential opens agent-device once at a time, and the open's entry is made only when agent-device answers.
  beginOpening(simlockLeaseId: string): boolean {
    if (this.#opening.has(simlockLeaseId)) return false;
    this.#opening.add(simlockLeaseId);
    return true;
  }

  endOpening(simlockLeaseId: string): void {
    this.#opening.delete(simlockLeaseId);
  }

  startWaiting(leaseId: string): void {
    this.#waiting.set(leaseId, (this.#waiting.get(leaseId) ?? 0) + 1);
  }

  stopWaiting(leaseId: string): void {
    const left = (this.#waiting.get(leaseId) ?? 0) - 1;
    if (left > 0) this.#waiting.set(leaseId, left);
    else this.#waiting.delete(leaseId);
  }

  waitingIds(): readonly string[] {
    return [...this.#waiting.keys()];
  }

  constructor(readonly clock: Clock) {}

  add(leaseId: string, entry: FrontMapEntry): void {
    this.#prune();
    this.#held.set(leaseId, { ...entry, releasing: false });
  }

  get(leaseId: string): HeldView | undefined {
    this.#prune();
    return this.#held.get(leaseId);
  }

  // why: the entries a handover identity opened are its own, and the owner's token does not list them, so neither sees the other's.
  liveOf(identity: Identity): readonly (HeldView & { readonly leaseId: string })[] {
    this.#prune();
    return [...this.#held]
      .filter(
        ([, held]) =>
          held.identity.principal === identity.principal &&
          held.endedAt === undefined &&
          (identity.scope === undefined
            ? held.simlockLeaseId === undefined
            : openedUnder(held, identity.scope)),
      )
      .map(([leaseId, held]) => ({ ...held, leaseId }));
  }

  setDeviceKey(leaseId: string, deviceKey: string): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined && held.deviceKey === undefined) held.deviceKey = deviceKey;
  }

  setName(leaseId: string, name: string | undefined): void {
    const held = this.#held.get(leaseId);
    if (held === undefined) return;
    held.named = true;
    if (name !== undefined) held.name = name;
  }

  markRestored(leaseId: string): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined) held.restored = true;
  }

  setTtl(leaseId: string, ttlMs: number): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined) held.ttlMs = ttlMs;
  }

  setDeadline(leaseId: string, deadline: number): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined) held.deadline = deadline;
  }

  beginRelease(leaseId: string): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined) held.releasing = true;
  }

  cancelRelease(leaseId: string): void {
    const held = this.#held.get(leaseId);
    if (held !== undefined) held.releasing = false;
  }

  markEnded(leaseId: string, by: EndedBy = "simlock"): void {
    const held = this.#held.get(leaseId);
    if (held === undefined || held.endedAt !== undefined) return;
    if (by === "simlock" && held.releasing) return;
    held.endedAt = this.clock.now();
    held.endedBy = by;
    held.releasing = false;
  }

  async refresh(
    list: (identity: Identity) => Promise<readonly ListedLease[]>,
    stillHeld: (leaseId: string) => boolean = () => false,
  ): Promise<void> {
    this.#prune();
    const now = this.clock.now();
    const byPrincipal = new Map<string, { identity: Identity; oldest: number; ids: string[] }>();
    for (const [id, held] of this.#held) {
      if (held.endedAt !== undefined || held.deadline > now) continue;
      // why: a handover identity lists only its own lease, so it is asked for apart from the owner's token.
      const key = `${held.identity.principal}\u0000${held.identity.scope?.handoverId ?? ""}`;
      const group = byPrincipal.get(key);
      if (group === undefined) {
        byPrincipal.set(key, {
          identity: held.identity,
          ids: [id],
          oldest: held.deadline,
        });
      } else {
        group.ids.push(id);
        group.oldest = Math.min(group.oldest, held.deadline);
      }
    }
    const groups = [...byPrincipal.values()]
      .sort((a, b) => a.oldest - b.oldest)
      .slice(0, MAX_PRINCIPALS_PER_REFRESH);
    await Promise.all(
      groups.map(async (group) => {
        let listed: readonly ListedLease[];
        try {
          listed = await list(group.identity);
        } catch {
          return;
        }
        for (const id of group.ids) {
          const held = this.#held.get(id);
          if (held === undefined) continue;
          const simlockId = held.simlockLeaseId ?? id;
          const found = listed.find((lease) => lease.id === simlockId);
          if (found === undefined) {
            if (!stillHeld(simlockId)) this.markEnded(id);
          } else held.deadline = found.ttlDeadline;
        }
      }),
    );
  }

  #prune(): void {
    const now = this.clock.now();
    for (const [id, held] of this.#held) {
      if (held.endedAt !== undefined && now - held.endedAt >= held.ttlMs) this.#held.delete(id);
    }
  }
}
