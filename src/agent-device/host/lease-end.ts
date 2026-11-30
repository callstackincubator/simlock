import type { EndedLease, LeaseEndParticipant } from "../../leasing/index.js";
import type { Filesystem } from "../../ports/index.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import {
  classifyCall,
  type CallClass,
  commandLeaseId,
  LEASE_GONE,
  leaseIdOf,
  readReply,
  readRpcBody,
  replyData,
} from "../shared/rpc.js";
import type { AgentDeviceUpstream } from "./upstream.js";

// why: the ids of ended leases are remembered so a late reply writes nothing; the cap keeps that memory bounded.
const MAX_ENDED_IDS = 4096;
// why: the session names come from the wire, so a lease remembers a bounded number of them.
const MAX_SESSION_NAMES = 64;
// why: the lease id comes from the wire and is a folder name as it is, so only a plain one is trusted; a separator would make a path.
const FOLDER_PART = /^[A-Za-z0-9._-]+$/;
// why: agent-device writes each character of a tenant or `--session` name outside this set as `_` in its folder name, so the folder is found by the same rewrite, and no separator survives it.
const UNSAFE_FOLDER_CHARACTER = /[^A-Za-z0-9._-]/g;

interface Served {
  readonly tenantId: string;
  readonly sessions: Set<string>;
}

export class ReleaseScopeRecord {
  readonly #scopes = new Map<string, ReleaseScope>();
  readonly #allocating = new Map<string, Promise<ReleaseScope | undefined>>();
  readonly #releasing = new Map<string, Promise<boolean>>();
  readonly #ended = new Set<string>();
  readonly #served = new Map<string, Served>();
  // why: a handover credential's open names agent-device's own lease id, while the scope, the served names and the lease end are all kept under the handed-over lease's id; these maps join them, and an open joins its ids only once agent-device answered it.
  readonly #keyOf = new Map<string, string>();
  readonly #agentIdsOf = new Map<string, string[]>();
  readonly #opening = new Map<string, string>();

  // why: the front tells the host which handed-over lease an open belongs to before the call reaches the proxy; a lease id the owner chose can be granted again, so an open on it also lifts the mark its earlier end left.
  expectOpen(agentId: string, leaseId: string): void {
    this.#ended.delete(leaseId);
    this.#opening.set(agentId, leaseId);
    if (this.#opening.size > MAX_ENDED_IDS) {
      const oldest = this.#opening.keys().next().value;
      if (oldest !== undefined) this.#opening.delete(oldest);
    }
  }

  #attach(agentId: string, leaseId: string): void {
    this.#keyOf.set(agentId, leaseId);
    const ids = this.#agentIdsOf.get(leaseId) ?? [];
    if (!ids.includes(agentId)) ids.push(agentId);
    this.#agentIdsOf.set(leaseId, ids);
    if (this.#keyOf.size > MAX_ENDED_IDS) {
      const oldest = this.#keyOf.keys().next().value;
      if (oldest !== undefined) this.#keyOf.delete(oldest);
    }
  }

  keyOf(leaseId: string): string {
    return this.#keyOf.get(leaseId) ?? leaseId;
  }

  // why: the lease id agent-device holds the handed-over lease under: the latest open's, or the lease's own when no handover credential opened it.
  agentIdOf(leaseId: string): string {
    return this.#agentIdsOf.get(leaseId)?.at(-1) ?? leaseId;
  }

  detach(leaseId: string): void {
    this.#scopes.delete(leaseId);
  }

  // why: the lease end needs the tenant and the `--session` names to find the folders agent-device made, and only a call through this daemon names them.
  serve(leaseId: string, tenantId: string, session: string | undefined): void {
    if (this.#ended.has(leaseId)) return;
    const served = this.#served.get(leaseId) ?? { sessions: new Set<string>(), tenantId };
    this.#served.set(leaseId, served);
    if (session !== undefined && served.sessions.size < MAX_SESSION_NAMES) {
      served.sessions.add(session);
    }
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  folderNames(leaseId: string): readonly string[] {
    const served = this.#served.get(leaseId);
    if (served === undefined) return [];
    const own = this.#agentIdsOf.get(leaseId) ?? [leaseId];
    return [
      ...own.filter((id) => FOLDER_PART.test(id)),
      ...[...own, ...served.sessions].map((name) =>
        `${served.tenantId}_${name}`.replace(UNSAFE_FOLDER_CHARACTER, "_"),
      ),
    ];
  }

  get(leaseId: string): ReleaseScope | undefined {
    return this.#scopes.get(leaseId);
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  allocating(leaseId: string): Promise<ReleaseScope | undefined> | undefined {
    return this.#allocating.get(leaseId);
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  releasing(leaseId: string): Promise<boolean> | undefined {
    return this.#releasing.get(leaseId);
  }

  async trackAllocate(
    leaseId: string,
    reply: Promise<Response>,
    opened?: string,
  ): Promise<Response> {
    const scope = reply.then(
      async (response) => {
        const text = await response.clone().text();
        const reading = readReply(text, "allocate");
        const read =
          reading.kind === "success"
            ? readReleaseScope(replyData(reading.result)?.["lease"])
            : undefined;
        if (read !== undefined && !this.#ended.has(leaseId)) {
          this.#scopes.set(leaseId, read);
          if (opened !== undefined) this.#attach(opened, leaseId);
        }
        return read;
      },
      () => undefined,
    );
    this.#allocating.set(leaseId, scope);
    try {
      await scope;
    } finally {
      if (this.#allocating.get(leaseId) === scope) this.#allocating.delete(leaseId);
      if (opened !== undefined) this.#opening.delete(opened);
    }
    return reply;
  }

  async trackRelease(
    leaseId: string,
    reply: Promise<Response>,
    signal: AbortSignal,
  ): Promise<Response> {
    const answered = reply.then(
      async (response) => {
        const text = await response.clone().text();
        const ok = readReply(text).kind === "success" && !signal.aborted;
        if (ok && !this.#ended.has(leaseId)) this.#scopes.delete(leaseId);
        return ok;
      },
      () => false,
    );
    // why: a request its caller hung up on counts as aborted at once, even if the daemon is slow to notice.
    const succeeded = raceAbort(answered, signal).then((outcome) => outcome === true);
    this.#releasing.set(leaseId, succeeded);
    try {
      await succeeded;
    } finally {
      if (this.#releasing.get(leaseId) === succeeded) this.#releasing.delete(leaseId);
    }
    return reply;
  }

  // why: once the participant owns a lease id, a reply arriving later must not bring its entry back.
  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  own(leaseId: string): void {
    this.#ended.add(leaseId);
    if (this.#ended.size > MAX_ENDED_IDS) {
      const oldest = this.#ended.values().next().value;
      if (oldest !== undefined) this.#ended.delete(oldest);
    }
  }

  // why: one place turns a named call into what the record keeps, under the handed-over lease's key when the agent-device lease is joined to one.
  follow(named: NamedCall, reply: Promise<Response>, signal: AbortSignal): Promise<Response> {
    const opening = named.kind === "allocate" ? this.#opening.get(named.leaseId) : undefined;
    const key = opening ?? this.keyOf(named.leaseId);
    if (named.tenantId !== undefined) this.serve(key, named.tenantId, named.session);
    if (named.kind === "allocate") {
      return this.trackAllocate(key, reply, opening === undefined ? undefined : named.leaseId);
    }
    if (named.kind === "release") return this.trackRelease(key, reply, signal);
    return reply;
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  drop(leaseId: string): void {
    this.#scopes.delete(leaseId);
    this.#served.delete(leaseId);
    this.#agentIdsOf.delete(leaseId);
  }
}

export function recordingFetch(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const named = await nameCall(request);
    const reply = upstream.fetch(request);
    if (named === undefined) return reply;
    return record.follow(named, reply, request.signal);
  };
}

interface NamedCall {
  readonly kind: CallClass;
  readonly leaseId: string;
  readonly tenantId: string | undefined;
  readonly session: string | undefined;
}

// why: the host learns which handed-over lease an open belongs to from the front, before the call reaches the proxy, which forwards none of the caller's headers; only an open names a new agent-device lease, so no other call joins an id to a lease.
export async function attachCall(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
  request: Request,
  leaseId: string,
): Promise<void> {
  const named = await nameCall(request);
  if (named?.kind !== "allocate") return;
  const earlier = record.agentIdOf(leaseId);
  const scope = record.get(leaseId);
  // why: an open that replaces an earlier one (after a gateway restart the worker's agent-device lease may still be open) ends the earlier lease first; when that fails the open fails, and the lease's end still finds the earlier one.
  if (scope !== undefined && earlier !== leaseId && earlier !== named.leaseId) {
    await releaseOnDaemon(upstream, earlier, scope, request.signal);
    if (request.signal.aborted) return;
    record.detach(leaseId);
  }
  record.expectOpen(named.leaseId, leaseId);
}

async function nameCall(request: Request): Promise<NamedCall | undefined> {
  if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/rpc")) {
    return undefined;
  }
  const read = await readRpcBody(request.clone());
  if (read.kind !== "request") return undefined;
  const kind = classifyCall(read.method, read.params);
  const leaseId = leaseIdOf(read.params["leaseId"]) ?? commandLeaseId(read.params);
  if (leaseId === undefined) return undefined;
  const tenantId = read.params["tenantId"];
  const session = read.params["session"];
  return {
    kind,
    leaseId,
    session: kind === "command" && typeof session === "string" ? session : undefined,
    tenantId: typeof tenantId === "string" ? tenantId : undefined,
  };
}

const ABORTED = Symbol("aborted");

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve(ABORTED);
      return;
    }
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// why: the one way the host asks agent-device to end a lease by its own id, for a lease's end and for an open that replaces an earlier one.
async function releaseOnDaemon(
  upstream: AgentDeviceUpstream,
  agentId: string,
  scope: ReleaseScope,
  signal: AbortSignal,
): Promise<void> {
  const current = upstream.current();
  if (current.state !== "running") return;
  let text: string;
  try {
    const response = await upstream.fetch(
      new Request(`${current.baseUrl}/rpc`, {
        body: JSON.stringify({
          id: "simlock-lease-end",
          jsonrpc: "2.0",
          method: "agent_device.lease.release",
          params: { ...scope, leaseId: agentId },
        }),
        headers: {
          authorization: `Bearer ${current.token}`,
          "content-type": "application/json",
          "x-agent-device-tenant": scope.tenantId,
        },
        method: "POST",
        signal,
      }),
    );
    text = await response.text();
  } catch (error) {
    if (signal.aborted) return;
    throw error;
  }
  settleRelease(readReply(text));
}

function settleRelease(reading: ReturnType<typeof readReply>): void {
  if (reading.kind === "success") return;
  // why: a lease agent-device no longer holds is as ended as one it just released.
  if (reading.kind === "error" && reading.code !== undefined && LEASE_GONE.has(reading.code))
    return;
  throw new Error(
    reading.kind === "error"
      ? `agent-device refused the lease release: ${reading.code ?? "no code"}`
      : "agent-device did not answer the lease release",
  );
}

export interface SessionFolders {
  readonly filesystem: Filesystem;
  // why: the daemon's `sessions` folder, where agent-device makes one folder per session address and removes none.
  readonly directory: string;
}

export class AgentDeviceLeaseEnd implements LeaseEndParticipant {
  constructor(
    readonly upstream: AgentDeviceUpstream,
    readonly record: ReleaseScopeRecord,
    readonly folders: SessionFolders,
  ) {}

  async leaseEnded(ended: EndedLease, signal: AbortSignal): Promise<void> {
    const { leaseId } = ended;
    this.record.own(leaseId);
    try {
      await this.#end(leaseId, signal);
    } finally {
      try {
        await this.#removeFolders(leaseId);
      } finally {
        this.record.drop(leaseId);
      }
    }
  }

  async #removeFolders(leaseId: string): Promise<void> {
    const { directory, filesystem } = this.folders;
    await Promise.all(
      this.record.folderNames(leaseId).map((name) => filesystem.rm(`${directory}/${name}`)),
    );
  }

  async #end(leaseId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const scope = await this.#scopeOf(leaseId, signal);
    if (scope === undefined) return;
    if (this.upstream.current().state !== "running") return;
    const releasing = this.record.releasing(leaseId);
    if (releasing !== undefined) {
      const outcome = await raceAbort(releasing, signal);
      if (outcome === ABORTED || outcome) return;
    }
    await this.#release(leaseId, scope, signal);
  }

  async #scopeOf(leaseId: string, signal: AbortSignal): Promise<ReleaseScope | undefined> {
    const allocating = this.record.allocating(leaseId);
    const allocated = allocating === undefined ? undefined : await raceAbort(allocating, signal);
    return allocated === ABORTED ? undefined : (allocated ?? this.record.get(leaseId));
  }

  async #release(leaseId: string, scope: ReleaseScope, signal: AbortSignal): Promise<void> {
    await releaseOnDaemon(this.upstream, this.record.agentIdOf(leaseId), scope, signal);
  }
}
