import type { Identity } from "../../auth/index.js";
import type { ModuleRegistryView } from "../../modules/index.js";
import type { AgentDevicePlatform } from "../host/agent-device-supervisor.js";
import type { AgentDeviceHost } from "../host/host.js";
import { ATTACH_HEADER, FRONT_PREFIX } from "../shared/paths.js";
import { frontReplyFor, leaseEndedByHost, notAvailable } from "../shared/replies.js";
import { classifyCall, readRpcBody } from "../shared/rpc.js";
import { workerTenant } from "../shared/tenant.js";

export type LinkStatus =
  | {
      readonly state: "running";
      // why: a link that serves many hosts names the ceiling only for a lease it can place; the front reads it from `status(leaseId)`.
      readonly leaseMaxTtlMs?: number;
      readonly platforms: readonly AgentDevicePlatform[];
    }
  | { readonly state: "unavailable"; readonly reason: string; readonly retriable: boolean }
  // why: the lease may still exist, but only its worker can say, and the worker is not connected or not yet read.
  | { readonly state: "unreachable" };

// why: a lease the front may rebuild an entry for after a gateway restart, with what the entry needs.
export interface AdoptableLease {
  readonly leaseId: string;
  readonly address: string;
  readonly platform: "ios" | "android";
  readonly model: string;
  readonly physical?: boolean;
  readonly target: string;
  readonly ttlMs: number;
  readonly ttlDeadline: number;
}

export interface HostLink {
  // why: only a link that serves many hosts routes non-RPC requests by the lease header and fans out `devices`; the gateway's link and a worker's routed link do.
  readonly readsLeaseHeader: boolean;
  // why: after a gateway restart agent-device still holds the owner's leases its worker kept; a worker's own restart restarts its agent-device, which then holds none.
  readonly agentDeviceOutlivesFront?: boolean;
  // why: capabilities a lease request must require so it lands on a host that can serve agent-device; none means any worker.
  readonly leaseRequires?: readonly string[];
  // why: `handedOver` says `leaseId` came from the gateway's lease header, so a link that serves many hosts reads that lease's daemon from its registry.
  status(leaseId?: string, identity?: Identity, handedOver?: boolean): Promise<LinkStatus>;
  forward(request: Request, identity: Identity, leaseId?: string): Promise<Response>;
  // why: a link adopts leases made before the front's map was empty: the gateway's from its index, a worker's from its registry snapshot.
  adoptable?(identity: Identity): readonly AdoptableLease[];
  // why: the lease a handover identity is held to, with what the front needs to open agent-device on its device; undefined when this link no longer holds it.
  attachedLease?(identity: Identity): AdoptableLease | undefined;
  // why: a lease the front asked for in this process is its allocate's to keep or release, never to adopt.
  asked?(leaseId: string): void;
  // why: only a link that serves many hosts can tell a lease its list left out for a moment from one the host ended; a worker's list is the source, so a lease missing there is final.
  stillHeld?(leaseId: string): boolean;
  dispose?(): void;
}

interface RoutedHosts {
  readonly simulators: AgentDeviceHost;
  readonly phones: AgentDeviceHost;
}

type Role = keyof RoutedHosts;

// why: a client reads `/health` before it names a lease, so it pins the simulator daemon's proxy and daemon ids; the phone daemon's differ and would refuse every phone call, so a phone call carries no pin.
function dropInstancePins(request: Request): void {
  request.headers.delete("x-agent-device-instance");
  request.headers.delete("x-agent-device-upstream-instance");
}

// why: the header names the handed-over lease: a handover identity's own call carries it from the front's link, a relayed call from the gateway's, and a client's copy never counts.
function attachedLeaseOf(request: Request, identity: Identity): string | undefined {
  const header = request.headers.get(ATTACH_HEADER);
  if (identity.scope !== undefined) return identity.scope.leaseId;
  return identity.via === "relay" && header !== null ? header : undefined;
}

// why: a lease id can be granted again, so a call authenticated under the earlier grant never reaches the new one; and auth binds a handover credential to its lease, so the owner check only keeps the link from serving a lease its principal does not own should that binding ever be wrong.
function isServedTo(
  lease: { readonly grantedAt: number; readonly ownerId: string },
  identity: Identity,
): boolean {
  if (identity.scope !== undefined && identity.scope.grantedAt !== lease.grantedAt) return false;
  return identity.via === "relay" || lease.ownerId === identity.principal;
}

// why: a memory made before the registry knew the grant has no grant to compare, so any end clears it.
function isGrant(remembered: number | undefined, ended: number): boolean {
  return remembered === undefined || remembered === ended;
}

// why: a worker runs one agent-device daemon for simulators and one for phones; this link holds a host for each and remembers which daemon each lease was allocated on.
export class RoutedHostLink implements HostLink {
  readonly readsLeaseHeader = true;
  // why: a lease id can be granted again, so each memory names the grant it was made for and `forget` clears only that grant's.
  readonly #roles = new Map<
    string,
    { readonly grantedAt: number | undefined; readonly role: Role }
  >();
  readonly #asked = new Map<string, number | undefined>();

  constructor(
    private readonly hosts: RoutedHosts,
    private readonly registry: ModuleRegistryView,
  ) {}

  async status(leaseId?: string, identity?: Identity, handedOver = false): Promise<LinkStatus> {
    return this.#onPhone(leaseId, identity, handedOver)
      ? this.#phoneStatus()
      : this.hosts.simulators.status();
  }

  // why: a relayed handed-over call names the lease only in the gateway's header, so its daemon is read from the registry as `forward` reads it; an ordinary relayed call reads `#roles` alone, as `forward` does.
  #onPhone(leaseId: string | undefined, identity: Identity | undefined, handedOver: boolean) {
    if (identity?.scope !== undefined) return this.#holdsPhone(identity.scope.leaseId);
    if (leaseId === undefined) return false;
    if (this.#roles.get(leaseId)?.role === "phones") return true;
    return handedOver && identity?.via === "relay" && this.#holdsPhone(leaseId);
  }

  #holdsPhone(leaseId: string): boolean {
    const { devices, leases } = this.registry.snapshot;
    const lease = leases.find((candidate) => candidate.id === leaseId);
    return devices.find((candidate) => candidate.id === lease?.deviceId)?.spec.physical === true;
  }

  async forward(request: Request, identity: Identity, leaseId?: string): Promise<Response> {
    const attachedId = attachedLeaseOf(request, identity);
    if (attachedId !== undefined) return this.#forwardAttached(request, identity, attachedId);
    const role = await this.#roleOf(request, leaseId);
    if (role === "phones") {
      const status = await this.#phoneStatus();
      if (status.state === "unavailable") {
        return frontReplyFor(request, notAvailable(status.reason, status.retriable));
      }
      dropInstancePins(request);
    }
    // why: a relayed call's principal is the gateway's tenant already, which names its lease; a worker's own call gets its lease's tenant here.
    const tenant =
      identity.via === "relay" ? identity.principal : workerTenant(identity.principal, leaseId);
    return this.hosts[role].forward(request, identity, tenant);
  }

  // why: a handed-over lease's daemon is read from its device in the registry each time, so nothing is remembered and nothing is left to forget.
  async #forwardAttached(request: Request, identity: Identity, leaseId: string): Promise<Response> {
    const lease = this.registry.snapshot.leases.find((candidate) => candidate.id === leaseId);
    if (lease === undefined || !isServedTo(lease, identity)) {
      return frontReplyFor(request, leaseEndedByHost());
    }
    const role: Role = this.#holdsPhone(leaseId) ? "phones" : "simulators";
    if (role === "phones") {
      const status = await this.#phoneStatus();
      if (status.state === "unavailable") {
        return frontReplyFor(request, notAvailable(status.reason, status.retriable));
      }
      dropInstancePins(request);
    }
    // why: no tenant goes with the call: the lease's attach makes its own and replaces any other (I9).
    return this.hosts[role].forward(request, identity, undefined, {
      grantedAt: lease.grantedAt,
      leaseId,
      live: () =>
        this.registry.snapshot.leases.some(
          (candidate) => candidate.id === leaseId && candidate.grantedAt === lease.grantedAt,
        ),
    });
  }

  attachedLease(identity: Identity): AdoptableLease | undefined {
    const { devices, leases } = this.registry.snapshot;
    const lease = leases.find(
      (candidate) =>
        candidate.id === identity.scope?.leaseId &&
        candidate.ownerId === identity.principal &&
        candidate.grantedAt === identity.scope.grantedAt,
    );
    return lease === undefined
      ? undefined
      : this.#facts(
          lease,
          devices.find((candidate) => candidate.id === lease.deviceId),
        );
  }

  asked(leaseId: string): void {
    this.#asked.set(leaseId, this.#grantOf(leaseId));
  }

  // why: after a worker restart the front map is empty, but the registry still holds the caller's leases, so each one the front made (requester id is its lease id) is rebuilt as an entry.
  adoptable(identity: Identity): readonly AdoptableLease[] {
    const { devices, leases } = this.registry.snapshot;
    return leases.flatMap((lease) => {
      if (
        lease.requesterId !== lease.id ||
        lease.ownerId !== identity.principal ||
        this.#asked.has(lease.id)
      ) {
        return [];
      }
      const adopted = this.#adopted(
        lease,
        devices.find((candidate) => candidate.id === lease.deviceId),
      );
      return adopted === undefined ? [] : [adopted];
    });
  }

  #adopted(
    lease: ModuleRegistryView["snapshot"]["leases"][number],
    device: ModuleRegistryView["snapshot"]["devices"][number] | undefined,
  ): AdoptableLease | undefined {
    const adopted = this.#facts(lease, device);
    if (adopted?.physical === true) {
      this.#roles.set(lease.id, { grantedAt: lease.grantedAt, role: "phones" });
    }
    return adopted;
  }

  #facts(
    lease: ModuleRegistryView["snapshot"]["leases"][number],
    device: ModuleRegistryView["snapshot"]["devices"][number] | undefined,
  ): AdoptableLease | undefined {
    if (device === undefined) return undefined;
    const { spec } = device;
    const address = spec.physical ? device.driverDeviceId : device.address;
    if (address === undefined || address === "") return undefined;
    return {
      address,
      leaseId: lease.id,
      model: spec.model,
      platform: spec.platform,
      ...(spec.physical ? { physical: true } : {}),
      target: "mobile",
      ttlDeadline: lease.ttlDeadline,
      ttlMs: lease.ttlMs,
    };
  }

  // why: a lease that ended no longer needs its daemon remembered, and the map holds only live phone leases.
  forget(leaseId: string, grantedAt: number): void {
    if (isGrant(this.#roles.get(leaseId)?.grantedAt, grantedAt)) this.#roles.delete(leaseId);
    if (isGrant(this.#asked.get(leaseId), grantedAt)) this.#asked.delete(leaseId);
  }

  #grantOf(leaseId: string): number | undefined {
    return this.registry.snapshot.leases.find((candidate) => candidate.id === leaseId)?.grantedAt;
  }

  // why: the phone daemon's reason is named with its role, so an agent can tell it from the simulator daemon's.
  async #phoneStatus(): Promise<LinkStatus> {
    const status = await this.hosts.phones.status();
    return status.state === "unavailable"
      ? {
          reason: `phone daemon: ${status.reason}`,
          retriable: status.retriable,
          state: "unavailable",
        }
      : status;
  }

  async #roleOf(request: Request, leaseId: string | undefined): Promise<Role> {
    const known = leaseId === undefined ? undefined : this.#roles.get(leaseId);
    if (known !== undefined) return known.role;
    if (!(await this.#allocatesPhone(request))) return "simulators";
    if (leaseId !== undefined) {
      this.#roles.set(leaseId, { grantedAt: this.#grantOf(leaseId), role: "phones" });
    }
    return "phones";
  }

  async #allocatesPhone(request: Request): Promise<boolean> {
    if (request.method !== "POST" || new URL(request.url).pathname !== `${FRONT_PREFIX}/rpc`) {
      return false;
    }
    const read = await readRpcBody(request.clone());
    if (read.kind !== "request" || classifyCall(read.method, read.params) !== "allocate") {
      return false;
    }
    const address = read.params["serial"] ?? read.params["udid"];
    return this.registry.snapshot.devices.some(
      (device) => device.physical && device.driverDeviceId === address,
    );
  }
}
