import type { Identity } from "../../auth/index.js";
import type { ModuleRegistryView } from "../../modules/index.js";
import type { AgentDevicePlatform } from "../host/agent-device-supervisor.js";
import type { AgentDeviceHost } from "../host/host.js";
import { ATTACH_HEADER, FRONT_PREFIX } from "../shared/paths.js";
import { frontReplyFor, notAvailable } from "../shared/replies.js";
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
  // why: capabilities a lease request must require so it lands on a host that can serve agent-device; none means any worker.
  readonly leaseRequires?: readonly string[];
  status(leaseId?: string, identity?: Identity): Promise<LinkStatus>;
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

// why: a relayed call's principal is the gateway's tenant already, which names its lease; a worker's own call gets its lease's tenant, and a handover identity's calls all get the handed-over lease's, whatever lease they name. The header names the lease the host ends agent-device's by: a worker's own scoped call sets it, a relayed one carries the gateway's, and a client's copy goes.
function tenantOf(request: Request, identity: Identity, leaseId: string | undefined): string {
  if (identity.via === "relay") return identity.principal;
  request.headers.delete(ATTACH_HEADER);
  if (identity.scope !== undefined) request.headers.set(ATTACH_HEADER, identity.scope.leaseId);
  return workerTenant(identity.principal, identity.scope?.leaseId ?? leaseId);
}

// why: a worker runs one agent-device daemon for simulators and one for phones; this link holds a host for each and remembers which daemon each lease was allocated on.
export class RoutedHostLink implements HostLink {
  readonly readsLeaseHeader = true;
  readonly #roles = new Map<string, Role>();
  readonly #asked = new Set<string>();

  constructor(
    private readonly hosts: RoutedHosts,
    private readonly registry: ModuleRegistryView,
  ) {}

  async status(leaseId?: string, identity?: Identity): Promise<LinkStatus> {
    const held = identity?.scope?.leaseId ?? leaseId;
    const role = held === undefined ? undefined : this.#roles.get(held);
    if (role !== "phones") return this.hosts.simulators.status();
    return this.#phoneStatus();
  }

  async forward(request: Request, identity: Identity, leaseId?: string): Promise<Response> {
    // why: a handover identity's role is kept under its one lease, whatever agent-device lease id each call names, so the lease's end forgets it.
    const role = await this.#roleOf(request, identity.scope?.leaseId ?? leaseId);
    if (role === "phones") {
      const status = await this.#phoneStatus();
      if (status.state === "unavailable") {
        return frontReplyFor(request, notAvailable(status.reason, status.retriable));
      }
      dropInstancePins(request);
    }
    const tenant = tenantOf(request, identity, leaseId);
    return this.hosts[role].forward(request, identity, tenant);
  }

  asked(leaseId: string): void {
    this.#asked.add(leaseId);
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
    if (device === undefined) return undefined;
    const adopted = this.#facts(lease, device);
    if (adopted !== undefined && device.spec.physical) this.#roles.set(lease.id, "phones");
    return adopted;
  }

  attachedLease(identity: Identity): AdoptableLease | undefined {
    const { devices, leases } = this.registry.snapshot;
    const lease = leases.find(
      (candidate) =>
        candidate.id === identity.scope?.leaseId && candidate.ownerId === identity.principal,
    );
    return lease === undefined
      ? undefined
      : this.#facts(
          lease,
          devices.find((candidate) => candidate.id === lease.deviceId),
        );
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
  forget(leaseId: string): void {
    this.#roles.delete(leaseId);
    this.#asked.delete(leaseId);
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
    if (known !== undefined) return known;
    if (!(await this.#allocatesPhone(request))) return "simulators";
    if (leaseId !== undefined) this.#roles.set(leaseId, "phones");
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
