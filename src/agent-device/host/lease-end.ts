import type { EndedLease, LeaseEndParticipant } from "../../leasing/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import {
  classifyCall,
  type CallClass,
  commandLeaseId,
  leaseIdOf,
  readReply,
  readRpcBody,
  type ReplyReading,
  type RpcRead,
  replyData,
} from "../shared/rpc.js";
import type { AttachedLeases } from "./attached-lease.js";
import type { AgentDeviceUpstream } from "./upstream.js";

// why: the ids of ended leases are remembered so a late reply writes nothing; the cap keeps that memory bounded.
const MAX_ENDED_IDS = 4096;
// why: the session names come from the wire, so a lease remembers a bounded number of them.
const MAX_SESSION_NAMES = 64;
// why: the lease id comes from the wire and is a folder name as it is, so only a plain one is trusted; a separator would make a path.
const FOLDER_PART = /^[A-Za-z0-9._-]+$/;
// why: an ended lease whose sessions agent-device may still hold is kept for a later retry, and only this many of them.
const MAX_STALE_LEASES = 32;
// why: agent-device writes each character of a tenant or `--session` name outside this set as `_` in its folder name, so the folder is found by the same rewrite, and no separator survives it.
const UNSAFE_FOLDER_CHARACTER = /[^A-Za-z0-9._-]/g;

// why: agent-device logs a lease call under the `session` it was sent, outside any tenant, so every lease call is sent this one and its folder is the lease's tenant's.
const LEASE_SESSION = "lease";

function leaseCallSession(tenantId: string): string {
  return `${tenantId}:${LEASE_SESSION}`;
}

interface Served {
  readonly tenantId: string;
  readonly sessions: Set<string>;
}

// why: what closing an ended lease's sessions needs once the record has dropped that lease.
export interface StaleLease {
  readonly leaseId: string;
  readonly scope: ReleaseScope;
  readonly sessions: readonly string[];
}

export class ReleaseScopeRecord {
  readonly #scopes = new Map<string, ReleaseScope>();
  readonly #allocating = new Map<string, Promise<ReleaseScope | undefined>>();
  readonly #releasing = new Map<string, Promise<boolean>>();
  readonly #ended = new Set<string>();
  readonly #served = new Map<string, Served>();
  readonly #stale = new Map<string, StaleLease>();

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
    return [
      ...(FOLDER_PART.test(leaseId) ? [leaseId] : []),
      ...[leaseId, LEASE_SESSION, ...served.sessions].map((name) =>
        `${served.tenantId}_${name}`.replace(UNSAFE_FOLDER_CHARACTER, "_"),
      ),
    ];
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  sessionNames(leaseId: string): readonly string[] {
    return [...(this.#served.get(leaseId)?.sessions ?? [])];
  }

  // why: a lease end that could not confirm agent-device retired the lease's sessions leaves their device claim behind, so the next allocate retries their close.
  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  rememberStale(stale: StaleLease): void {
    if (stale.sessions.length === 0) return;
    this.#stale.delete(stale.leaseId);
    this.#stale.set(stale.leaseId, stale);
    if (this.#stale.size > MAX_STALE_LEASES) {
      const oldest = this.#stale.keys().next().value;
      if (oldest !== undefined) this.#stale.delete(oldest);
    }
  }

  staleLeases(): readonly StaleLease[] {
    return [...this.#stale.values()];
  }

  forgetStale(leaseId: string): void {
    this.#stale.delete(leaseId);
  }

  get(leaseId: string): ReleaseScope | undefined {
    return this.#scopes.get(leaseId);
  }

  allocating(leaseId: string): Promise<ReleaseScope | undefined> | undefined {
    return this.#allocating.get(leaseId);
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  releasing(leaseId: string): Promise<boolean> | undefined {
    return this.#releasing.get(leaseId);
  }

  async trackAllocate(leaseId: string, reply: Promise<Response>): Promise<Response> {
    const scope = reply.then(
      async (response) => {
        const text = await response.clone().text();
        const reading = readReply(text, "allocate");
        const read =
          reading.kind === "success"
            ? readReleaseScope(replyData(reading.result)?.["lease"])
            : undefined;
        if (read !== undefined && !this.#ended.has(leaseId)) this.#scopes.set(leaseId, read);
        return read;
      },
      () => undefined,
    );
    this.#allocating.set(leaseId, scope);
    try {
      await scope;
    } finally {
      if (this.#allocating.get(leaseId) === scope) this.#allocating.delete(leaseId);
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
        const ok = releasedLease(readReply(text)) && !signal.aborted;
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

  // fallow-ignore-next-line unused-class-member -- called by the allocate in this file.
  ended(leaseId: string): boolean {
    return this.#ended.has(leaseId);
  }

  // fallow-ignore-next-line unused-class-member -- called by the participant in this file.
  drop(leaseId: string): void {
    this.#scopes.delete(leaseId);
    this.#served.delete(leaseId);
  }
}

// why: agent-device 0.21.46 ends a lease's sessions only when its release removed the lease from its registry, which it says with `released: true`; `released: false` (the lease was already gone) ends none, so only `true` proves the sessions and their device claims are gone.
function releasedLease(reading: ReplyReading): boolean {
  return reading.kind === "success" && replyData(reading.result)?.["released"] === true;
}

export function recordingFetch(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const { named, forwarded } = await nameCall(request);
    if (named?.kind === "allocate") {
      if (named.tenantId !== undefined) record.serve(named.leaseId, named.tenantId, undefined);
      return allocate(upstream, record, named.leaseId, forwarded, request.signal);
    }
    const reply = upstream.fetch(forwarded);
    if (named?.tenantId !== undefined) {
      record.serve(named.leaseId, named.tenantId, named.session);
    }
    if (named?.kind === "release") return record.trackRelease(named.leaseId, reply, request.signal);
    return reply;
  };
}

// why: a session of an ended lease that agent-device never retired still claims the device, and refuses it to every later lease on that serial, so its close is retried and the allocate sent once more. The record tracks the whole of it, so a lease end arriving during the close waits for its last answer.
function allocate(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
  leaseId: string,
  forwarded: Request,
  signal: AbortSignal,
): Promise<Response> {
  return record.trackAllocate(
    leaseId,
    allocateOnceMore(upstream, record, leaseId, forwarded, signal),
  );
}

async function allocateOnceMore(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
  leaseId: string,
  forwarded: Request,
  signal: AbortSignal,
): Promise<Response> {
  const stale = record.staleLeases();
  const spare = stale.length > 0 ? forwarded.clone() : undefined;
  const answered = await upstream.fetch(forwarded);
  if (spare === undefined || !(await deviceInUse(answered))) return answered;
  if (!(await retireStale(upstream, record, stale, signal))) return answered;
  // why: a lease that ended during the close has nothing left to allocate for.
  if (record.ended(leaseId)) return answered;
  return upstream.fetch(spare);
}

async function deviceInUse(response: Response): Promise<boolean> {
  const reading = readReply(await response.clone().text());
  return reading.kind === "error" && reading.code === "DEVICE_IN_USE";
}

async function retireStale(
  upstream: AgentDeviceUpstream,
  record: ReleaseScopeRecord,
  stale: readonly StaleLease[],
  signal: AbortSignal,
): Promise<boolean> {
  let retired = false;
  for (const lease of stale) {
    if (await closeSessions(upstream, lease, signal)) {
      record.forgetStale(lease.leaseId);
      retired = true;
    }
  }
  return retired;
}

// why: a `close` on a session whose lease agent-device no longer holds makes agent-device end every session of that lease and clear their device claims, which a release of a lease it no longer holds does not.
async function closeSessions(
  upstream: AgentDeviceUpstream,
  lease: StaleLease,
  signal: AbortSignal,
): Promise<boolean> {
  const { leaseId, scope, sessions } = lease;
  const answers = await Promise.all(
    sessions.map(async (session) => {
      try {
        const text = await sendRpc(
          upstream,
          "agent_device.command",
          {
            command: "close",
            flags: { session },
            meta: {
              ...scope,
              leaseId,
              sessionExplicit: true,
              sessionIsolation: "tenant",
            },
            positionals: [],
            session,
            tenantId: scope.tenantId,
          },
          scope.tenantId,
          signal,
        );
        return text !== undefined && sessionClosed(readReply(text));
      } catch {
        return false;
      }
    }),
  );
  return answers.every(Boolean);
}

// why: `SESSION_NOT_FOUND` means agent-device holds no such session, so nothing of it is left to claim the device.
function sessionClosed(reading: ReplyReading): boolean {
  return (
    reading.kind === "success" || (reading.kind === "error" && reading.code === "SESSION_NOT_FOUND")
  );
}

interface NamedCall {
  readonly kind: CallClass;
  readonly leaseId: string;
  readonly tenantId: string | undefined;
  readonly session: string | undefined;
}

interface NamedRequest {
  readonly named: NamedCall | undefined;
  readonly forwarded: Request;
}

async function nameCall(request: Request): Promise<NamedRequest> {
  const unnamed = { forwarded: request, named: undefined };
  if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/rpc")) {
    return unnamed;
  }
  const read = await readRpcBody(request.clone());
  if (read.kind !== "request") return unnamed;
  const kind = classifyCall(read.method, read.params);
  const tenantId = read.params["tenantId"];
  const forwarded = leaseCallRequest(request, read, kind);
  const leaseId = leaseIdOf(read.params["leaseId"]) ?? commandLeaseId(read.params);
  if (leaseId === undefined) return { forwarded, named: undefined };
  return {
    forwarded,
    named: {
      kind,
      leaseId,
      session: commandSession(kind, read.params["session"]),
      tenantId: typeof tenantId === "string" ? tenantId : undefined,
    },
  };
}

function commandSession(kind: CallClass, session: unknown): string | undefined {
  return kind === "command" && typeof session === "string" ? session : undefined;
}

function leaseCallRequest(
  request: Request,
  read: Extract<RpcRead, { kind: "request" }>,
  kind: CallClass,
): Request {
  const tenantId = read.params["tenantId"];
  if (typeof tenantId !== "string") return request;
  if (kind !== "allocate" && kind !== "heartbeat" && kind !== "release") return request;
  const session = leaseCallSession(tenantId);
  const { body, params } = read;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    body: JSON.stringify({ ...body, params: { ...params, session } }),
    headers,
    method: request.method,
    signal: request.signal,
  });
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
    // why: a handed-over lease's agent-device lease is the attach's, so its end is the attach's too.
    readonly attached?: AttachedLeases,
  ) {}

  async leaseEnded(ended: EndedLease, signal: AbortSignal): Promise<void> {
    const { leaseId } = ended;
    this.record.own(leaseId);
    const attached = this.attached?.end(ended, signal);
    try {
      await this.#end(leaseId, signal);
    } finally {
      try {
        await this.#removeFolders(leaseId, await attached);
      } finally {
        this.record.drop(leaseId);
      }
    }
  }

  // why: every folder of an attached lease starts with its tenant, and no folder of another lease does (X36); the owner's folders are named by the record.
  async #removeFolders(leaseId: string, attachedTenant: string | undefined): Promise<void> {
    const { directory, filesystem } = this.folders;
    const attached =
      attachedTenant === undefined
        ? []
        : (await readNames(filesystem, directory)).filter((name) =>
            name.startsWith(`${attachedTenant}_`),
          );
    await Promise.all(
      [...this.record.folderNames(leaseId), ...attached].map((name) =>
        filesystem.rm(`${directory}/${name}`),
      ),
    );
  }

  async #end(leaseId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const scope = await this.#scopeOf(leaseId, signal);
    if (scope === undefined) return;
    const stale: StaleLease = { leaseId, scope, sessions: this.record.sessionNames(leaseId) };
    let retired = false;
    try {
      retired = await this.#retire(stale, signal);
    } finally {
      if (!retired) this.record.rememberStale(stale);
    }
  }

  // why: true only once agent-device confirmed the lease's sessions are gone, by `released: true` or by closing each of them; every other outcome, a refusal included, still closes them.
  async #retire(stale: StaleLease, signal: AbortSignal): Promise<boolean> {
    const { leaseId, scope } = stale;
    if (this.upstream.current().state !== "running") return false;
    const releasing = this.record.releasing(leaseId);
    if (releasing !== undefined) {
      const outcome = await raceAbort(releasing, signal);
      if (outcome === ABORTED) return false;
      if (outcome) return true;
    }
    let refusal: unknown;
    try {
      if (await this.#release(leaseId, scope, signal)) return true;
    } catch (error) {
      refusal = error;
    }
    if (signal.aborted) return false;
    const closed = await closeSessions(this.upstream, stale, signal);
    if (refusal !== undefined) throw refusal;
    return closed;
  }

  async #scopeOf(leaseId: string, signal: AbortSignal): Promise<ReleaseScope | undefined> {
    const allocating = this.record.allocating(leaseId);
    const allocated = allocating === undefined ? undefined : await raceAbort(allocating, signal);
    return allocated === ABORTED ? undefined : (allocated ?? this.record.get(leaseId));
  }

  async #release(leaseId: string, scope: ReleaseScope, signal: AbortSignal): Promise<boolean> {
    let text: string | undefined;
    try {
      text = await sendRpc(
        this.upstream,
        "agent_device.lease.release",
        { ...scope, leaseId, session: leaseCallSession(scope.tenantId) },
        scope.tenantId,
        signal,
      );
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
    if (text === undefined) return false;
    const reading = readReply(text);
    if (reading.kind === "success") return releasedLease(reading);
    throw new Error(
      reading.kind === "error"
        ? `agent-device refused the lease release: ${reading.code ?? "no code"}`
        : "agent-device did not answer the lease release",
    );
  }
}

// why: a call simlock makes to agent-device itself, with the daemon's own token and the tenant of the lease it is about, bypassing the proxy.
export async function sendRpc(
  upstream: AgentDeviceUpstream,
  method: string,
  params: Record<string, unknown>,
  tenant: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const current = upstream.current();
  if (current.state !== "running") return undefined;
  const response = await upstream.fetch(
    new Request(`${current.baseUrl}/rpc`, {
      body: JSON.stringify({ id: "simlock-lease-end", jsonrpc: "2.0", method, params }),
      headers: {
        authorization: `Bearer ${current.token}`,
        "content-type": "application/json",
        "x-agent-device-tenant": tenant,
      },
      method: "POST",
      signal,
    }),
  );
  return response.text();
}

// why: a `sessions` folder agent-device never made is nothing to remove, and any other failure to read it fails the end as a failure to remove does.
async function readNames(filesystem: Filesystem, directory: string): Promise<string[]> {
  try {
    return await filesystem.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
