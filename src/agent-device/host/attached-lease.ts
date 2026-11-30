import type { Clock } from "../../ports/index.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import { frontReply, leaseEndedByHost, notAvailable } from "../shared/replies.js";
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
import { sendRpc, sessionFolderNames } from "./lease-end.js";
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
  readonly text: string;
  readonly tenant: string;
}

interface OpenLease {
  readonly agentDeviceLeaseId: string;
  readonly scope: ReleaseScope;
  readonly tenant: string;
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
  readonly #ids = new Set<string>();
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
    this.#ids.add(id);
    if (this.#opened?.agentDeviceLeaseId === id) return this.#again(request, call, send);
    if (!(await this.#clearEarlier())) {
      return frontReply(notAvailable(NOT_ENDED), call);
    }
    this.#recorded = { agentDeviceLeaseId: id, tenant, text: call.text };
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
        this.#opened = { ...made, scope };
        this.#recorded = undefined;
      }
      return { ...outcome, accepted };
    } catch {
      return undefined;
    }
  }

  // why: the front's re-allocate after agent-device forgot the lease names the id this attach holds; it is forwarded, and a success only refreshes the scope.
  async #again(request: Request, call: Call, send: Send): Promise<Response> {
    const { response, text } = await this.#sendOwn(request, call.text, send);
    const scope = scopeOf(text);
    if (scope !== undefined && this.#opened !== undefined) {
      this.#opened = { ...this.#opened, scope };
    }
    return withoutBodyHeaders(response, text);
  }

  async #sendOwn(
    request: Request,
    text: string,
    send: Send,
  ): Promise<{ response: Response; text: string }> {
    // why: sent with the attach's own signal, so the agent hanging up leaves the host to settle what agent-device made.
    const own = new Request(request.url, {
      body: text,
      headers: request.headers,
      method: request.method,
      signal: this.#abort.signal,
    });
    // why: an upstream that ignores its signal would hold the open, and with it the lease's end, until agent-device answers.
    const cut = new Promise<never>((_resolve, reject) => {
      this.#abort.signal.addEventListener("abort", () => reject(new Error("the lease ended")), {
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
    return [...this.#ids].flatMap((id) => sessionFolderNames(tenant, id, this.#sessions));
  }

  // why: an earlier lease or an unsettled open must be gone before another open starts.
  async #clearEarlier(): Promise<boolean> {
    if (this.#opened !== undefined && !(await this.#release(this.#opened))) return false;
    return this.#recorded === undefined || (await this.#settle());
  }

  async #settle(signal?: AbortSignal): Promise<boolean> {
    const recorded = this.#recorded;
    if (recorded === undefined) return true;
    const body = JSON.parse(recorded.text) as { params?: Record<string, unknown> };
    const text = await this.#call(
      "agent_device.lease.allocate",
      body.params ?? {},
      recorded.tenant,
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
  ) {}

  async forward(
    target: AttachTarget,
    request: Request,
    tenant: string,
    send: Send,
  ): Promise<Response> {
    const call = await readRpcBody(request.clone());
    // why: the registry check, the read of the lease's grant and the attach's record are one step, so an open on a lease that ended is refused here and none outlives the lease.
    const attach = target.live() ? this.#attach(target) : undefined;
    if (call.kind !== "request") return send(request);
    if (classifyCall(call.method, call.params) !== "allocate") {
      attach?.serve(tenant, call.params["session"]);
      return send(request);
    }
    if (attach === undefined) return frontReply(leaseEndedByHost(), call);
    return attach.open(request, call, tenant, send);
  }

  // why: the end of a lease returns the folders its attach made, once its lease is released.
  // fallow-ignore-next-line unused-class-member -- called by the lease-end participant in `lease-end.ts`.
  async end(ended: Pick<EndedLease, "leaseId" | "grantedAt">, signal: AbortSignal) {
    const key = keyOf(ended);
    const attach = this.#attaches.get(key);
    this.#attaches.delete(key);
    try {
      return (await attach?.end(signal)) ?? [];
    } catch {
      return [];
    }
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

function keyOf(lease: { readonly leaseId: string; readonly grantedAt: number }): string {
  return `${lease.leaseId}@${String(lease.grantedAt)}`;
}
