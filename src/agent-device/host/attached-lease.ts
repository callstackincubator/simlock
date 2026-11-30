import type { Clock } from "../../ports/index.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import {
  alreadyOpen,
  frontReply,
  leaseEndedByHost,
  notAvailable,
  refusal,
} from "../shared/replies.js";
import {
  classifyCall,
  leaseCallFields,
  leaseGoneReason,
  leaseIdOf,
  readReply,
  readRpcBody,
  replyData,
  type RpcRead,
} from "../shared/rpc.js";
import type { EndedLease } from "../../leasing/index.js";
import { sendRpc, sessionFolderNames, type ReleaseScopeRecord } from "./lease-end.js";
import type { AgentDeviceUpstream } from "./upstream.js";

// why: the lease a handed-over call belongs to, as the worker's registry knows it; `live` reads the registry again, so a lease that ended between the link's check and a call's turn is seen.
export interface AttachTarget {
  readonly leaseId: string;
  readonly grantedAt: number;
  live(): boolean;
}

export type Send = (request: Request) => Promise<Response>;

type Call = RpcRead & { readonly kind: "request" };

// why: a settle or a release waits this long for agent-device before the attach keeps what it holds for the next try.
const STEP_MS = 10_000;
// why: the session names come from the wire, so an attach remembers a bounded number of them.
const MAX_SESSION_NAMES = 64;
const NOT_ENDED = "could not end an earlier open on this lease; try again";

// why: what the open sent, kept until agent-device's answer shows what it made: the same allocate sent again is answered with the lease the first one made (X31).
interface Recorded {
  readonly agentDeviceLeaseId: string;
  readonly params: Record<string, unknown>;
  readonly tenant: string;
}

interface OpenLease {
  readonly agentDeviceLeaseId: string;
  readonly scope: ReleaseScope;
  readonly tenant: string;
}

function carried(request: Request, text: string): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    body: text,
    headers,
    method: request.method,
    signal: request.signal,
  });
}

function withoutBodyHeaders(response: Response, text: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { headers, status: response.status });
}

// why: the scope agent-device's allocate answer carries, which a release must name in full.
function scopeOf(text: string): ReleaseScope | undefined {
  const reading = readReply(text, "allocate");
  return reading.kind === "success"
    ? readReleaseScope(replyData(reading.result)?.["lease"])
    : undefined;
}

// why: S4, the one owner of agent-device's lease on a handed-over lease, from before its open until its release; its opens, settles and releases run one at a time.
class Attach {
  readonly #abort = new AbortController();
  #queue: Promise<unknown> = Promise.resolve();
  #recorded: Recorded | undefined;
  #opened: OpenLease | undefined;
  #ended = false;
  #tenant: string | undefined;
  // why: an id maps to the agent-device generation that accepted it; a restart makes agent-device forget the id, so a later holder of it owns its folders.
  readonly #ids = new Map<string, number | undefined>();
  readonly #sessions = new Set<string>();

  constructor(
    private readonly upstream: AgentDeviceUpstream,
    private readonly clock: Clock,
  ) {}

  // why: the folders agent-device made for a session are named by the `--session` the call carried, which only a call through this host shows.
  serve(tenant: string, session: unknown): void {
    this.#tenant ??= tenant;
    if (typeof session === "string" && this.#sessions.size < MAX_SESSION_NAMES) {
      this.#sessions.add(session);
    }
  }

  open(request: Request, call: Call, tenant: string, send: Send): Promise<Response> {
    const run = this.#queue.then(() => this.#open(request, call, tenant, send));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #open(request: Request, call: Call, tenant: string, send: Send): Promise<Response> {
    if (this.#ended) return frontReply(leaseEndedByHost(), call);
    const id = leaseIdOf(leaseCallFields(call.params).leaseId) as string;
    this.#tenant = tenant;
    if (this.#opened?.agentDeviceLeaseId === id) {
      return this.#again(this.#opened, request, call, send);
    }
    if (!(await this.#clearEarlier())) {
      return frontReply(notAvailable(NOT_ENDED), call);
    }
    this.#recorded = { agentDeviceLeaseId: id, params: call.params, tenant };
    const outcome = await this.#try(request, call.text, { agentDeviceLeaseId: id, tenant }, send);
    if (outcome?.accepted === true) return withoutBodyHeaders(outcome.response, outcome.text);
    // why: a lease that ended has its open cut and its settle done by `end`, under leasing's signal, once.
    if (!this.#ended) await this.#settle();
    if (outcome === undefined) throw new Error("agent-device did not answer the open");
    return withoutBodyHeaders(outcome.response, outcome.text);
  }

  // why: an open its caller hung up on is the agent's no longer, so it is settled like one that failed.
  async #try(
    request: Request,
    text: string,
    made: Pick<OpenLease, "agentDeviceLeaseId" | "tenant">,
    send: Send,
  ): Promise<{ response: Response; text: string; accepted: boolean } | undefined> {
    try {
      const outcome = await this.#sendOwn(request, text, send);
      const scope = scopeOf(outcome.text);
      const accepted = scope !== undefined && !request.signal.aborted;
      if (accepted) {
        // why: only an id agent-device accepted names folders this attach made; a refused id is another lease's, the owner's included.
        this.#ids.set(made.agentDeviceLeaseId, this.#generation());
        this.#opened = { ...made, scope };
        this.#recorded = undefined;
      }
      return { ...outcome, accepted };
    } catch {
      return undefined;
    }
  }

  // why: the front's re-allocate after agent-device forgot the lease names the id this attach holds; it is forwarded, and a success only refreshes the scope.
  async #again(opened: OpenLease, request: Request, call: Call, send: Send): Promise<Response> {
    // why: agent-device answering nothing must not hold the queue past the front's own bound, or the next heartbeat's re-allocate is never sent (B10).
    const limit = new AbortController();
    const timer = this.clock.setTimer(STEP_MS, () => limit.abort());
    let sent: { response: Response; text: string };
    try {
      sent = await this.#sendOwn(request, call.text, send, limit.signal);
    } finally {
      this.clock.cancel(timer);
    }
    const { response, text } = sent;
    const scope = scopeOf(text);
    if (scope !== undefined) {
      this.#opened = { ...opened, scope };
      this.#ids.set(opened.agentDeviceLeaseId, this.#generation());
    }
    return withoutBodyHeaders(response, text);
  }

  async #sendOwn(
    request: Request,
    text: string,
    send: Send,
    bound?: AbortSignal,
  ): Promise<{ response: Response; text: string }> {
    // why: sent with the attach's own signal, so the agent hanging up leaves the host to settle what agent-device made.
    const signal =
      bound === undefined ? this.#abort.signal : AbortSignal.any([this.#abort.signal, bound]);
    const own = new Request(request.url, {
      body: text,
      headers: request.headers,
      method: request.method,
      signal,
    });
    // why: an upstream that ignores its signal would hold the open, and with it the lease's end, until agent-device answers.
    const cut = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("the lease ended or timed out")), {
        once: true,
      });
    });
    const response = await Promise.race([send(own), cut]);
    return { response, text: await Promise.race([response.text(), cut]) };
  }

  // why: a lease's end cuts whatever call this attach has running, then settles an unsettled open and releases the lease, under leasing's signal, and names the folders agent-device made.
  async end(signal: AbortSignal): Promise<readonly string[]> {
    this.#ended = true;
    this.#abort.abort();
    await this.#queue;
    if (this.#recorded !== undefined) await this.#settle(signal);
    if (this.#opened !== undefined) await this.#release(this.#opened, signal);
    const tenant = this.#tenant;
    if (tenant === undefined) return [];
    const now = this.#generation();
    // why: a folder behind L1's own tenant is L1's alone, so it goes for every id whatever its generation; the bare id folder is another lease's after a restart unless agent-device accepted or confirmed the id in this run.
    return [...this.#ids].flatMap(([id, accepted]) =>
      sessionFolderNames(tenant, id, this.#sessions).filter(
        (folder) => folder !== id || (accepted !== undefined && accepted === now),
      ),
    );
  }

  // why: an answer of success from agent-device for an id this attach holds shows the id is its own in this run, which a lost re-allocate reply left unknown.
  confirm(id: string): void {
    if (this.#ids.has(id)) this.#ids.set(id, this.#generation());
  }

  // why: a call that is not an allocate goes on as it came; a heartbeat agent-device answers with success confirms its id.
  async pass(request: Request, tenant: string, call: Call, send: Send): Promise<Response> {
    this.serve(tenant, call.params["session"]);
    const response = await send(request);
    if (classifyCall(call.method, call.params) === "heartbeat") {
      const id = leaseIdOf(leaseCallFields(call.params).leaseId);
      const reading = readReply(
        await response
          .clone()
          .text()
          .catch(() => ""),
      );
      if (id !== undefined && reading.kind === "success") this.confirm(id);
    }
    return response;
  }

  #generation(): number | undefined {
    const current = this.upstream.current();
    return current.state === "running" ? current.generation : undefined;
  }

  // why: an earlier lease or an unsettled open must be gone before another open starts.
  async #clearEarlier(): Promise<boolean> {
    if (this.#opened !== undefined && !(await this.#release(this.#opened))) return false;
    return this.#recorded === undefined || (await this.#settle());
  }

  async #settle(signal?: AbortSignal): Promise<boolean> {
    const recorded = this.#recorded;
    if (recorded === undefined) return true;
    const text = await this.#call(
      "agent_device.lease.allocate",
      recorded.params,
      recorded.tenant,
      signal,
    );
    if (text === undefined) return false;
    if (readReply(text, "allocate").kind === "error") {
      this.#recorded = undefined;
      return true;
    }
    const scope = scopeOf(text);
    if (scope === undefined) return false;
    const made = {
      agentDeviceLeaseId: recorded.agentDeviceLeaseId,
      scope,
      tenant: recorded.tenant,
    };
    if (!(await this.#release(made, signal))) return false;
    this.#recorded = undefined;
    return true;
  }

  async #release(lease: OpenLease, signal?: AbortSignal): Promise<boolean> {
    const text = await this.#call(
      "agent_device.lease.release",
      { ...lease.scope, leaseId: lease.agentDeviceLeaseId },
      lease.tenant,
      signal,
    );
    if (text === undefined) return false;
    const reading = readReply(text);
    if (reading.kind !== "success" && leaseGoneReason(reading) === undefined) return false;
    // why: agent-device answers a release of an id it does not hold as `{ok: true, released: false}`, which shows nothing about whose the id is.
    if (reading.kind === "success" && reading.result["released"] === true) {
      this.confirm(lease.agentDeviceLeaseId);
    }
    if (this.#opened === lease) this.#opened = undefined;
    return true;
  }

  async #call(
    method: string,
    params: Record<string, unknown>,
    tenant: string,
    outer: AbortSignal = this.#abort.signal,
  ): Promise<string | undefined> {
    const limit = new AbortController();
    const timer = this.clock.setTimer(STEP_MS, () => limit.abort());
    try {
      return await sendRpc(
        this.upstream,
        method,
        params,
        tenant,
        AbortSignal.any([limit.signal, outer]),
      );
    } catch {
      return undefined;
    } finally {
      this.clock.cancel(timer);
    }
  }
}

export class AttachedLeases {
  readonly #attaches = new Map<string, Attach>();

  constructor(
    private readonly upstream: AgentDeviceUpstream,
    private readonly clock: Clock,
    // why: read only, to see whether the owner has agent-device's lease on L1's own id, open or waiting (S4); a handed-over call never writes it.
    private readonly owner: ReleaseScopeRecord,
  ) {}

  async forward(
    target: AttachTarget,
    request: Request,
    tenant: string,
    send: Send,
  ): Promise<Response> {
    // why: only an RPC body is read, and it is read once and sent on as text: a copy of a large upload's body would never be read to its end.
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/rpc")) {
      return send(request);
    }
    const call = await readRpcBody(request);
    if (call.kind === "too-large") {
      return frontReply(refusal("refused: request body over 1 MiB"), { id: null });
    }
    if (call.kind === "malformed") {
      return frontReply(refusal("refused: send one JSON-RPC request"), { id: null });
    }
    // why: the registry check, the read of the lease's grant and the attach's record are one step, so an open on a lease that ended is refused here and none outlives the lease.
    const attach = target.live() ? this.#attach(target) : undefined;
    if (classifyCall(call.method, call.params) !== "allocate") {
      return passed(attach, request, call, tenant, send);
    }
    if (attach === undefined) return frontReply(leaseEndedByHost(), call);
    if (this.#ownerHolds(target.leaseId)) return frontReply(alreadyOpen(target.leaseId), call);
    return attach.open(request, call, tenant, send);
  }

  #ownerHolds(leaseId: string): boolean {
    return this.owner.get(leaseId) !== undefined || this.owner.allocating(leaseId) !== undefined;
  }

  // why: the end of a lease returns the folders its attach made, once its lease is released.
  // fallow-ignore-next-line unused-class-member -- called by the lease-end participant in `lease-end.ts`.
  async end(ended: Pick<EndedLease, "leaseId" | "grantedAt">, signal: AbortSignal) {
    const key = keyOf(ended);
    const attach = this.#attaches.get(key);
    this.#attaches.delete(key);
    return (await attach?.end(signal)) ?? [];
  }

  #attach(target: AttachTarget): Attach {
    const key = keyOf(target);
    let attach = this.#attaches.get(key);
    if (attach === undefined) {
      attach = new Attach(this.upstream, this.clock);
      this.#attaches.set(key, attach);
    }
    return attach;
  }
}

// why: a call that is not an allocate goes on as it came, and the attach of its lease, when there is one, sees it.
function passed(
  attach: Attach | undefined,
  request: Request,
  call: Call,
  tenant: string,
  send: Send,
): Promise<Response> {
  const own = carried(request, call.text);
  return attach === undefined ? send(own) : attach.pass(own, tenant, call, send);
}

function keyOf(lease: { readonly leaseId: string; readonly grantedAt: number }): string {
  return `${lease.leaseId}@${String(lease.grantedAt)}`;
}
