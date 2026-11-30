import type { Clock } from "../../ports/index.js";
import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import { frontReply, notAvailable } from "../shared/replies.js";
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
import { sendRpc } from "./lease-end.js";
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

// why: S4, the one owner of agent-device's lease on a handed-over lease, from before its open until its release; its opens, settles and releases run one at a time.
class Attach {
  readonly #abort = new AbortController();
  #queue: Promise<unknown> = Promise.resolve();
  #recorded: Recorded | undefined;
  #opened: OpenLease | undefined;

  constructor(
    private readonly upstream: AgentDeviceUpstream,
    private readonly clock: Clock,
  ) {}

  open(request: Request, call: Call, tenant: string, send: Send): Promise<Response> {
    const run = this.#queue.then(() => this.#open(request, call, tenant, send));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #open(request: Request, call: Call, tenant: string, send: Send): Promise<Response> {
    const id = leaseIdOf(leaseCallFields(call.params).leaseId) as string;
    if (this.#opened?.agentDeviceLeaseId === id) return this.#again(request, call, send);
    if (!(await this.#clearEarlier())) {
      return frontReply(notAvailable(NOT_ENDED), call);
    }
    this.#recorded = { agentDeviceLeaseId: id, tenant, text: call.text };
    let outcome: { response: Response; text: string } | undefined;
    try {
      outcome = await this.#sendOwn(request, call.text, send);
      const reading = readReply(outcome.text, "allocate");
      const scope =
        reading.kind === "success"
          ? readReleaseScope(replyData(reading.result)?.["lease"])
          : undefined;
      // why: an open its caller hung up on is the agent's no longer, so it is settled like one that failed.
      if (scope !== undefined && !request.signal.aborted) {
        this.#opened = { agentDeviceLeaseId: id, scope, tenant };
        this.#recorded = undefined;
        return withoutBodyHeaders(outcome.response, outcome.text);
      }
    } catch {
      outcome = undefined;
    }
    await this.#settle();
    if (outcome === undefined) throw new Error("agent-device did not answer the open");
    return withoutBodyHeaders(outcome.response, outcome.text);
  }

  // why: the front's re-allocate after agent-device forgot the lease names the id this attach holds; it is forwarded, and a success only refreshes the scope.
  async #again(request: Request, call: Call, send: Send): Promise<Response> {
    const { response, text } = await this.#sendOwn(request, call.text, send);
    const reading = readReply(text, "allocate");
    const scope =
      reading.kind === "success"
        ? readReleaseScope(replyData(reading.result)?.["lease"])
        : undefined;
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
    const response = await send(own);
    return { response, text: await response.text() };
  }

  // why: an earlier lease or an unsettled open must be gone before another open starts.
  async #clearEarlier(): Promise<boolean> {
    if (this.#opened !== undefined && !(await this.#release(this.#opened))) return false;
    return this.#recorded === undefined || (await this.#settle());
  }

  async #settle(): Promise<boolean> {
    const recorded = this.#recorded;
    if (recorded === undefined) return true;
    const body = JSON.parse(recorded.text) as { params?: Record<string, unknown> };
    const text = await this.#call(
      "agent_device.lease.allocate",
      body.params ?? {},
      recorded.tenant,
    );
    if (text === undefined) return false;
    const reading = readReply(text, "allocate");
    if (reading.kind === "error") {
      this.#recorded = undefined;
      return true;
    }
    const scope =
      reading.kind === "success"
        ? readReleaseScope(replyData(reading.result)?.["lease"])
        : undefined;
    if (scope === undefined) return false;
    const made = {
      agentDeviceLeaseId: recorded.agentDeviceLeaseId,
      scope,
      tenant: recorded.tenant,
    };
    if (!(await this.#release(made))) return false;
    this.#recorded = undefined;
    return true;
  }

  async #release(lease: OpenLease): Promise<boolean> {
    const text = await this.#call(
      "agent_device.lease.release",
      { ...lease.scope, leaseId: lease.agentDeviceLeaseId },
      lease.tenant,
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
  ): Promise<string | undefined> {
    const limit = new AbortController();
    const timer = this.clock.setTimer(STEP_MS, () => limit.abort());
    try {
      return await sendRpc(
        this.upstream,
        method,
        params,
        tenant,
        AbortSignal.any([limit.signal, this.#abort.signal]),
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
    if (call.kind !== "request" || classifyCall(call.method, call.params) !== "allocate") {
      return send(request);
    }
    const key = `${target.leaseId}@${String(target.grantedAt)}`;
    let attach = this.#attaches.get(key);
    if (attach === undefined) {
      attach = new Attach(this.upstream, this.clock);
      this.#attaches.set(key, attach);
    }
    return attach.open(request, call, tenant, send);
  }
}
