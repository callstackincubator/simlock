import { randomBytes } from "node:crypto";

import type { Clock } from "../../ports/clock/index.js";
import { RESTORE_HEADER } from "../shared/paths.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import {
  alreadyOpen,
  frontReply,
  frontReplyFor,
  leaseEndedByHost,
  leaseNotOpen,
  notAvailable,
  refusal,
} from "../shared/replies.js";
import {
  classifyCall,
  leaseCallFields,
  releaseSettled,
  leaseIdOf,
  readReply,
  readRpcBody,
  replyData,
  type RpcRead,
} from "../shared/rpc.js";
import type { EndedLease } from "../../leasing/index.js";
import { sendRpc, type ReleaseScopeRecord } from "./lease-end.js";
import type { AgentDeviceUpstream } from "./upstream.js";

// why: the lease a handed-over call belongs to, as the worker's registry knows it; `live` reads the registry again, so a lease that ended between the link's check and a call's turn is seen.
export interface AttachTarget {
  readonly leaseId: string;
  readonly grantedAt: number;
  live(): boolean;
}

// why: a call is sent under a tenant, and an attach sends every call of its lease under its own.
export type Send = (request: Request, tenant: string) => Promise<Response>;

type Call = RpcRead & { readonly kind: "request" };

// why: a settle or a release waits this long for agent-device before the attach keeps what it holds for the next try.
const STEP_MS = 10_000;
const BODY_REFUSALS = {
  malformed: "refused: send one JSON-RPC request",
  "too-large": "refused: request body over 1 MiB",
} as const;
const NOT_ENDED = "could not end an earlier open on this lease; try again";

// why: what the open sent, kept until agent-device's answer shows what it made: the same allocate sent again is answered with the lease the first one made (X31).
interface Recorded {
  readonly agentDeviceLeaseId: string;
  readonly params: Record<string, unknown>;
}

interface OpenLease {
  readonly agentDeviceLeaseId: string;
  readonly scope: ReleaseScope;
}

// why: the id and the tenant are 32 random lower-case hex characters, which agent-device accepts and no folder name can confuse with another lease's.
function randomHex(): string {
  return randomBytes(16).toString("hex");
}

// why: the lease id agent-device's reply names, which the CLI uses from then on (X37).
function leaseIdOfReply(text: string): string | undefined {
  const reading = readReply(text, "allocate");
  if (reading.kind !== "success") return undefined;
  const lease = replyData(reading.result)?.["lease"];
  return typeof lease === "object" && lease !== null
    ? leaseIdOf((lease as Record<string, unknown>)["leaseId"])
    : undefined;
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
  // why: made with the attach and never sent by a caller, so every folder agent-device makes for this lease starts with it and no other lease's does (X36).
  readonly tenant = randomHex();
  // why: a lease call runs in the session the caller named, and agent-device writes its events to `sessions/<session>`, so each of this lease's calls names one behind its tenant (X38).
  readonly #session = `${this.tenant}:lease`;

  constructor(
    private readonly upstream: AgentDeviceUpstream,
    private readonly clock: Clock,
    // why: a queued open runs after the call that queued it was checked, so it reads the registry again at its turn.
    private readonly live: () => boolean,
  ) {}

  open(request: Request, call: Call, send: Send): Promise<Response> {
    const run = this.#queue.then(() => this.#open(request, call, send));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  // why: the front's re-allocate runs in the same line as the opens, so it never overlaps a settle or a release.
  restore(request: Request, call: Call, send: Send): Promise<Response> {
    const run = this.#queue.then(() => this.#restore(request, call, send));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #restore(request: Request, call: Call, send: Send): Promise<Response> {
    if (this.#ended || !this.live()) return frontReply(leaseEndedByHost(), call);
    const opened = this.#opened;
    // why: an attach that is not open under the id the front names was lost with a restart, or never opened it, and nothing is sent for it.
    if (
      opened === undefined ||
      opened.agentDeviceLeaseId !== leaseIdOf(leaseCallFields(call.params).leaseId)
    ) {
      return frontReply(leaseNotOpen(), call);
    }
    return this.#again(opened, request, call, send);
  }

  async #open(request: Request, call: Call, send: Send): Promise<Response> {
    if (this.#ended || !this.live()) return frontReply(leaseEndedByHost(), call);
    if (!(await this.#clearEarlier())) {
      return frontReply(notAvailable(NOT_ENDED), call);
    }
    // why: the id the CLI sent is never used; agent-device names the lease the CLI uses from then on (X37).
    const id = randomHex();
    const params = { ...call.params, leaseId: id, session: this.#session };
    this.#recorded = { agentDeviceLeaseId: id, params };
    const text = JSON.stringify({ ...call.body, params });
    const outcome = await this.#try(request, text, send);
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
    send: Send,
  ): Promise<{ response: Response; text: string; accepted: boolean } | undefined> {
    try {
      const outcome = await this.#sendOwn(request, text, send);
      const scope = scopeOf(outcome.text);
      const named = leaseIdOfReply(outcome.text);
      const accepted = scope !== undefined && named !== undefined && !request.signal.aborted;
      if (accepted) {
        // why: always the id the reply names, never the one sent (X31).
        this.#opened = { agentDeviceLeaseId: named, scope };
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
      sent = await this.#sendOwn(request, this.inSession(call), send, limit.signal);
    } finally {
      this.clock.cancel(timer);
    }
    const { response, text } = sent;
    const scope = scopeOf(text);
    if (scope !== undefined) this.#opened = { ...opened, scope };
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
    const response = await Promise.race([send(own, this.tenant), cut]);
    return { response, text: await Promise.race([response.text(), cut]) };
  }

  // why: the body of a lease call as it is sent: the call's own, in this lease's session.
  inSession(call: Call): string {
    return JSON.stringify({ ...call.body, params: { ...call.params, session: this.#session } });
  }

  // why: a lease's end cuts whatever call this attach has running, then settles an unsettled open and releases the lease, under leasing's signal alone.
  async end(signal: AbortSignal): Promise<string> {
    this.#ended = true;
    this.#abort.abort();
    await this.#queue;
    if (this.#recorded !== undefined) await this.#settle(signal);
    if (this.#opened !== undefined) await this.#release(this.#opened, signal);
    return this.tenant;
  }

  // why: an earlier lease or an unsettled open must be gone before another open starts.
  async #clearEarlier(): Promise<boolean> {
    if (this.#opened !== undefined && !(await this.#release(this.#opened))) return false;
    return this.#recorded === undefined || (await this.#settle());
  }

  // why: the same allocate sent again, straight to agent-device, is answered with the lease the first one made, which is then released by the id and scope that reply names (X31).
  async #settle(signal?: AbortSignal): Promise<boolean> {
    const recorded = this.#recorded;
    if (recorded === undefined) return true;
    const text = await this.#call("agent_device.lease.allocate", recorded.params, signal);
    if (text === undefined) return false;
    if (readReply(text, "allocate").kind === "error") {
      this.#recorded = undefined;
      return true;
    }
    const scope = scopeOf(text);
    const named = leaseIdOfReply(text);
    if (scope === undefined || named === undefined) return false;
    if (!(await this.#release({ agentDeviceLeaseId: named, scope }, signal))) return false;
    this.#recorded = undefined;
    return true;
  }

  async #release(lease: OpenLease, signal?: AbortSignal): Promise<boolean> {
    const text = await this.#call(
      "agent_device.lease.release",
      { ...lease.scope, leaseId: lease.agentDeviceLeaseId },
      signal,
    );
    if (text === undefined) return false;
    const reading = readReply(text);
    if (!releaseSettled(reading)) return false;
    if (this.#opened === lease) this.#opened = undefined;
    return true;
  }

  // why: a call this attach sends itself carries its tenant in the params, since agent-device reads the tenant of an RPC only there (X40); bounded unless a lease's end runs it, which leasing's signal alone bounds.
  async #call(
    method: string,
    params: Record<string, unknown>,
    ending?: AbortSignal,
  ): Promise<string | undefined> {
    const limit = new AbortController();
    const timer =
      ending === undefined ? this.clock.setTimer(STEP_MS, () => limit.abort()) : undefined;
    try {
      return await sendRpc(
        this.upstream,
        method,
        { ...params, session: this.#session, tenantId: this.tenant },
        this.tenant,
        ending ?? AbortSignal.any([limit.signal, this.#abort.signal]),
      );
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) this.clock.cancel(timer);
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

  async forward(target: AttachTarget, request: Request, send: Send): Promise<Response> {
    // why: the registry check, the read of the lease's grant and the attach's record are one step, so a call on a lease that ended is answered here and none outlives the lease; a health probe asks nothing of the lease.
    const attach = target.live() ? this.#attach(target) : undefined;
    // why: only an RPC body is read, and it is read once and sent on as text: a copy of a large upload's body would never be read to its end.
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/rpc")) {
      return this.#notRpc(request, attach, send);
    }
    const call = await readRpcBody(request);
    if (call.kind !== "request") return frontReply(refusal(BODY_REFUSALS[call.kind]), { id: null });
    if (attach === undefined) return frontReply(leaseEndedByHost(), call);
    const kind = classifyCall(call.method, call.params);
    if (kind === "allocate") return this.#allocate(target, attach, request, call, send);
    const lease = kind === "heartbeat" || kind === "release";
    return send(carried(request, lease ? attach.inSession(call) : call.text), attach.tenant);
  }

  // why: the front marks its own re-allocate, which restores the open; a client's allocate is an open, refused while the owner holds agent-device's lease on L1's own id.
  #allocate(
    target: AttachTarget,
    attach: Attach,
    request: Request,
    call: Call,
    send: Send,
  ): Promise<Response> | Response {
    if (request.headers.get(RESTORE_HEADER) === "1") return attach.restore(request, call, send);
    if (this.#ownerHolds(target.leaseId)) return frontReply(alreadyOpen(target.leaseId), call);
    return attach.open(request, call, send);
  }

  // why: a call that is no RPC (health, an upload) carries no lease call: it goes on while the lease lives, a health probe always, and is answered as ended once the lease is over.
  #notRpc(request: Request, attach: Attach | undefined, send: Send): Promise<Response> | Response {
    if (attach !== undefined || new URL(request.url).pathname.endsWith("/health")) {
      return send(request, attach?.tenant ?? randomHex());
    }
    return frontReplyFor(request, leaseEndedByHost());
  }

  #ownerHolds(leaseId: string): boolean {
    return this.owner.get(leaseId) !== undefined || this.owner.allocating(leaseId) !== undefined;
  }

  // why: the end of a lease returns the folders its attach made, once its lease is released.
  // fallow-ignore-next-line unused-class-member -- called by the lease-end participant in `lease-end.ts`.
  async end(
    ended: Pick<EndedLease, "leaseId" | "grantedAt">,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const key = keyOf(ended);
    const attach = this.#attaches.get(key);
    this.#attaches.delete(key);
    return attach?.end(signal);
  }

  #attach(target: AttachTarget): Attach {
    const key = keyOf(target);
    let attach = this.#attaches.get(key);
    if (attach === undefined) {
      attach = new Attach(this.upstream, this.clock, () => target.live());
      this.#attaches.set(key, attach);
    }
    return attach;
  }
}

function keyOf(lease: { readonly leaseId: string; readonly grantedAt: number }): string {
  return `${lease.leaseId}@${String(lease.grantedAt)}`;
}
