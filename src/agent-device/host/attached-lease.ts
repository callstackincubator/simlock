import { readReleaseScope, type ReleaseScope } from "../shared/release-scope.js";
import {
  classifyCall,
  leaseCallFields,
  leaseIdOf,
  readReply,
  readRpcBody,
  replyData,
  type RpcRead,
} from "../shared/rpc.js";

// why: the lease a handed-over call belongs to, as the worker's registry knows it; `live` reads the registry again, so a lease that ended between the link's check and a call's turn is seen.
export interface AttachTarget {
  readonly leaseId: string;
  readonly grantedAt: number;
  live(): boolean;
}

export type Send = (request: Request) => Promise<Response>;

type Call = RpcRead & { readonly kind: "request" };

interface OpenLease {
  readonly agentDeviceLeaseId: string;
  readonly scope: ReleaseScope;
}

// why: S4, the one owner of agent-device's lease on a handed-over lease, from before its open until its release.
class Attach {
  readonly #abort = new AbortController();
  opened: OpenLease | undefined;

  async open(request: Request, call: Call, send: Send): Promise<Response> {
    // why: the open is sent with this attach's own signal, so the agent hanging up leaves the host to settle what agent-device made.
    const own = new Request(request.url, {
      body: call.text,
      headers: request.headers,
      method: request.method,
      signal: this.#abort.signal,
    });
    const response = await send(own);
    const text = await response.text();
    const reading = readReply(text, "allocate");
    const id = leaseIdOf(leaseCallFields(call.params).leaseId);
    if (reading.kind === "success" && id !== undefined) {
      const scope = readReleaseScope(replyData(reading.result)?.["lease"]);
      if (scope !== undefined) this.opened = { agentDeviceLeaseId: id, scope };
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(text, { headers, status: response.status });
  }
}

export class AttachedLeases {
  readonly #attaches = new Map<string, Attach>();

  async forward(target: AttachTarget, request: Request, send: Send): Promise<Response> {
    const call = await readRpcBody(request.clone());
    if (call.kind !== "request" || classifyCall(call.method, call.params) !== "allocate") {
      return send(request);
    }
    const key = `${target.leaseId}@${String(target.grantedAt)}`;
    let attach = this.#attaches.get(key);
    if (attach === undefined) {
      attach = new Attach();
      this.#attaches.set(key, attach);
    }
    return attach.open(request, call, send);
  }
}
