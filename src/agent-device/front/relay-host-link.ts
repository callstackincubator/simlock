import type { Identity } from "../../auth/index.js";
import type { ModuleRelayExpects } from "../../modules/index.js";
import type { Clock, TimerHandle } from "../../ports/clock/index.js";
import type { AgentDevicePlatform } from "../host/agent-device-supervisor.js";
import { agentDeviceLeaseMaxTtlMs } from "../shared/daemon-environment.js";
import { ATTACH_HEADER, FRONT_PREFIX } from "../shared/paths.js";
import { isRpcCall } from "../shared/rpc.js";
import { relayTenant } from "../shared/tenant.js";
import {
  frontReplyFor,
  leaseEndedByHost,
  markUnreachableAnswer,
  refusal,
  workerUnreachable,
} from "../shared/replies.js";
import type { AdoptableLease, HostLink, LinkStatus } from "./host-link.js";

export interface FleetWorker {
  readonly id: string;
  readonly platforms: readonly AgentDevicePlatform[];
  readonly leaseMaxTtlMs: number;
  readonly drained: boolean;
}

export interface PlacedLease {
  readonly workerId: string;
  readonly ownerId: string;
  // why: the worker's own id for the lease, which a handover identity's call names to the worker's host.
  readonly workerLeaseId: string;
  // why: a lease id can be granted again, and a handover identity belongs to one grant.
  readonly grantedAt: number;
}

// why: a lease the index holds for a principal, with what the view of its worker says.
export interface FleetLeaseFacts {
  readonly leaseId: string;
  readonly requesterId: string;
  readonly workerId: string;
  readonly connected: boolean;
  // why: true once the worker's view was read since it connected.
  readonly refreshed: boolean;
  // why: present only when the view lists the lease and its device.
  readonly listed?: {
    readonly address: string;
    readonly platform: "ios" | "android";
    readonly model: string;
    readonly physical?: boolean;
    readonly deviceClass?: string;
    readonly ttlMs: number;
    readonly ttlDeadline: number;
  };
}

// why: the edge imports nothing from the gateway, so the gateway's parts reach the link only through this port, built in `gateway.ts` from the gateway context.
export interface FleetPort {
  readonly instanceId: string;
  // why: when this gateway process started, which opens the window in which a lease it cannot place may still come back.
  readonly startedAt: number;
  leaseOf(leaseId: string): PlacedLease | undefined;
  // why: connected, agent-device available, catalog read and `lease.maxTtlMs` known; drained workers are listed too, so an allocate with only drained ones reaches routing, which answers NO_CAPACITY.
  capableWorkers(): readonly FleetWorker[];
  // why: a drained worker keeps serving the leases it holds, so a lease's holder is judged without the drain flag.
  holder(workerId: string): FleetWorker | undefined;
  // why: whether the lease's worker is connected and read; undefined for a worker the gateway has no view of.
  reach(workerId: string): { readonly connected: boolean; readonly refreshed: boolean } | undefined;
  leasesOf(ownerId: string): readonly FleetLeaseFacts[];
  relay(
    workerId: string,
    request: Request,
    tenant: string,
    leaseId?: string,
    expects?: ModuleRelayExpects,
  ): Promise<Response>;
  onLeaseRemoved(listener: (lease: PlacedLease & { readonly leaseId: string }) => void): void;
}

export interface RelayHostLinkOptions {
  readonly fleet: FleetPort;
  readonly clock: Clock;
  // why: the gateway's own `lease.maxTtlMs`, the longest a lease it granted can live, bounds how long the link still routes a lease its index dropped.
  readonly leaseMaxTtlMs: number;
}

const NO_WORKER = "no worker connected to this gateway can serve agent-device";
const HOLDER_CANNOT = "the worker holding this lease cannot serve agent-device";
const TOO_OLD = "refused: this agent-device is too old to use through a gateway; update it";
const SWEEP_MS = 60_000;
// why: after a restart the workers reconnect within this long; until then a lease the index lacks may still be one of theirs.
const START_WINDOW_MS = 60_000;
const WORKER_UNREACHABLE = "WORKER_UNREACHABLE";
const TARGET_OF_CLASS: Record<string, string> = { desktop: "desktop", tv: "tv" };
const FORBIDDEN = 403;

const UNREACHABLE: LinkStatus = { state: "unreachable" };

// why: a lease's device is read from its worker's view, which is usable only while the worker is connected and its view was read since.
function readable(facts: FleetLeaseFacts): AdoptableLease | undefined {
  const { listed } = facts;
  if (!facts.connected || !facts.refreshed || listed === undefined) return undefined;
  return {
    address: listed.address,
    leaseId: facts.leaseId,
    model: listed.model,
    platform: listed.platform,
    ...(listed.physical === undefined ? {} : { physical: listed.physical }),
    target: TARGET_OF_CLASS[listed.deviceClass ?? ""] ?? "mobile",
    ttlDeadline: listed.ttlDeadline,
    ttlMs: listed.ttlMs,
  };
}

// why: an upload chunk's 308 names the offset to resume from, and an artifact is a file to save; the gateway passes neither on for another call.
function relayExpects(request: Request): ModuleRelayExpects | undefined {
  const path = new URL(request.url).pathname.slice(FRONT_PREFIX.length);
  if (request.method === "PUT" && /^\/upload\/direct\/[^/]+$/.test(path)) return "upload-chunk";
  return request.method === "GET" && /^\/artifacts\/./.test(path) ? "artifact" : undefined;
}

interface Kept extends PlacedLease {
  readonly since: number;
}

function notYours(leaseId: string): string {
  return `refused: lease ${leaseId} is not one of yours on this gateway`;
}

function refuseRequest(request: Request, message: string, status?: number): Promise<Response> {
  return frontReplyFor(request, refusal(message, status));
}

export class RelayHostLink implements HostLink {
  readonly leaseRequires: readonly string[] = ["agent-device"];
  readonly readsLeaseHeader = true;
  readonly agentDeviceOutlivesFront = true;
  readonly #kept = new Map<string, Kept>();
  readonly #asked = new Set<string>();
  #sweep: TimerHandle | undefined;
  #disposed = false;

  constructor(private readonly options: RelayHostLinkOptions) {
    options.fleet.onLeaseRemoved((lease) => {
      this.#asked.delete(lease.leaseId);
      this.#keep(lease);
    });
  }

  status(named?: string, identity?: Identity): Promise<LinkStatus> {
    // why: a handover identity's call, naming agent-device's id or none, is held to the handed-over lease.
    const leaseId = identity?.scope?.leaseId ?? named;
    if (leaseId === undefined || identity === undefined) return Promise.resolve(this.#anyStatus());
    const placed = this.#place(leaseId);
    if (placed === undefined && this.#inStartWindow()) return Promise.resolve(UNREACHABLE);
    if (placed?.ownerId !== identity.principal) return Promise.resolve(this.#anyStatus());
    return Promise.resolve(this.#holderStatus(placed));
  }

  async forward(request: Request, identity: Identity, leaseId?: string): Promise<Response> {
    // why: a client pins the daemon it read `/health` from, which with several workers is often not the lease's worker's daemon, and that daemon refuses every pinned call as an instance mismatch (409).
    request.headers.delete("x-agent-device-instance");
    request.headers.delete("x-agent-device-upstream-instance");
    request.headers.delete(ATTACH_HEADER);
    const { instanceId } = this.options.fleet;
    if (identity.scope !== undefined)
      return this.#forwardAttached(request, identity, identity.scope.leaseId);
    if (leaseId === undefined) {
      return this.#forwardBare(request, relayTenant(instanceId, identity.principal, undefined));
    }
    const placed = this.#place(leaseId);
    if (placed === undefined || placed.ownerId !== identity.principal) {
      return refuseRequest(request, notYours(leaseId), FORBIDDEN);
    }
    const tenant = relayTenant(instanceId, identity.principal, leaseId);
    return this.#relay(placed.workerId, request, tenant, leaseId);
  }

  // why: the handed-over lease is relayed to its worker under the tenant of its own gateway lease id, and the worker's id for it travels in a header the worker's link reads, since the call names agent-device's id.
  async #forwardAttached(request: Request, identity: Identity, leaseId: string): Promise<Response> {
    const placed = this.options.fleet.leaseOf(leaseId);
    // why: auth binds a handover credential to its lease, and this check keeps the link from relaying a lease its principal does not own should that binding ever be wrong.
    if (
      placed === undefined ||
      placed.ownerId !== identity.principal ||
      placed.grantedAt !== identity.scope?.grantedAt
    ) {
      return frontReplyFor(request, leaseEndedByHost());
    }
    request.headers.set(ATTACH_HEADER, placed.workerLeaseId);
    const tenant = relayTenant(this.options.fleet.instanceId, identity.principal, leaseId);
    return this.#relay(placed.workerId, request, tenant);
  }

  asked(leaseId: string): void {
    this.#asked.add(leaseId);
  }

  adoptable(identity: Identity): readonly AdoptableLease[] {
    return this.options.fleet.leasesOf(identity.principal).flatMap((facts) => {
      if (facts.requesterId !== facts.leaseId || this.#asked.has(facts.leaseId)) return [];
      const adopted = readable(facts);
      return adopted === undefined ? [] : [adopted];
    });
  }

  attachedLease(identity: Identity): AdoptableLease | undefined {
    const placed = identity.scope === undefined ? undefined : this.#place(identity.scope.leaseId);
    if (placed?.grantedAt !== identity.scope?.grantedAt) return undefined;
    const facts = this.options.fleet
      .leasesOf(identity.principal)
      .find((candidate) => candidate.leaseId === identity.scope?.leaseId);
    return facts === undefined ? undefined : readable(facts);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#sweep !== undefined) this.options.clock.cancel(this.#sweep);
    this.#sweep = undefined;
    this.#kept.clear();
    this.#asked.clear();
  }

  #holderStatus(placed: PlacedLease): LinkStatus {
    const reach = this.options.fleet.reach(placed.workerId);
    if (reach !== undefined && !(reach.connected && reach.refreshed)) return UNREACHABLE;
    const holder = this.options.fleet.holder(placed.workerId);
    if (holder === undefined)
      return { reason: HOLDER_CANNOT, retriable: true, state: "unavailable" };
    return {
      leaseMaxTtlMs: agentDeviceLeaseMaxTtlMs(holder.leaseMaxTtlMs),
      platforms: holder.platforms,
      state: "running",
    };
  }

  #inStartWindow(): boolean {
    return this.options.clock.now() - this.options.fleet.startedAt < START_WINDOW_MS;
  }

  // why: the relay fails with WORKER_UNREACHABLE when the uplink drops mid-call, and this link is the one place that names that to the agent.
  async #relay(
    workerId: string,
    request: Request,
    tenant: string,
    leaseId?: string,
  ): Promise<Response> {
    const asked = isRpcCall(request) ? request.clone() : request;
    try {
      return await this.options.fleet.relay(
        workerId,
        request,
        tenant,
        leaseId,
        relayExpects(request),
      );
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== WORKER_UNREACHABLE) throw error;
      return markUnreachableAnswer(await frontReplyFor(asked, workerUnreachable()));
    }
  }

  #anyStatus(): LinkStatus {
    const capable = this.options.fleet.capableWorkers();
    if (capable.length === 0) return { reason: NO_WORKER, retriable: true, state: "unavailable" };
    const platforms = new Set(capable.flatMap((worker) => worker.platforms));
    return { platforms: [...platforms], state: "running" };
  }

  async #forwardBare(request: Request, tenant: string): Promise<Response> {
    const path = new URL(request.url).pathname.slice(FRONT_PREFIX.length);
    if (request.method !== "GET" || path !== "/health") return refuseRequest(request, TOO_OLD);
    const worker = this.options.fleet.capableWorkers().find((candidate) => !candidate.drained);
    if (worker === undefined) throw new Error(NO_WORKER);
    return this.options.fleet.relay(worker.id, request, tenant);
  }

  stillHeld(leaseId: string): boolean {
    return this.options.fleet.leaseOf(leaseId) !== undefined;
  }

  #place(leaseId: string): PlacedLease | undefined {
    this.#expire();
    return this.options.fleet.leaseOf(leaseId) ?? this.#kept.get(leaseId);
  }

  #keep(lease: PlacedLease & { readonly leaseId: string }): void {
    if (this.#disposed) return;
    this.#kept.set(lease.leaseId, {
      grantedAt: lease.grantedAt,
      ownerId: lease.ownerId,
      since: this.options.clock.now(),
      workerId: lease.workerId,
      workerLeaseId: lease.workerLeaseId,
    });
    this.#armSweep();
  }

  #expire(): void {
    const now = this.options.clock.now();
    for (const [leaseId, kept] of this.#kept) {
      if (now - kept.since > this.options.leaseMaxTtlMs) this.#kept.delete(leaseId);
    }
  }

  #armSweep(): void {
    if (this.#sweep !== undefined) return;
    this.#sweep = this.options.clock.setTimer(SWEEP_MS, () => {
      this.#sweep = undefined;
      this.#expire();
      if (this.#kept.size > 0 && !this.#disposed) this.#armSweep();
    });
  }
}
