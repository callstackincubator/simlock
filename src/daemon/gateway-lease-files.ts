import type { Identity } from "../auth/index.js";
import { withCallersLeaseId } from "./callers-lease-id.js";
import { DispatchError } from "../dispatch/index.js";
import { attachmentOf, MAX_FILE_BYTES } from "../lease-files/index.js";
import type { HttpLeaseFiles } from "../http/app.js";

// why: only `main.ts` imports the gateway, so the relay is typed by the shape of the call it takes.
export interface GatewayLeaseFilesOptions {
  readonly relay: (
    workerId: string,
    call: {
      readonly target: string;
      readonly request: Request;
      readonly tenant: string;
      readonly leaseId?: string;
      readonly upload?: { readonly name: string; readonly silenceMs: number };
    },
  ) => Promise<Response>;
  readonly requesterPrefix: string;
  readonly silenceMs?: number;
}

// why: the worker cuts an upload silent for the same 330 s, so the gateway's bound is the one the caller meets first.
const UPLOAD_SILENCE_MS = 330_000;

/** why: a gateway holds no file; it relays each file request to the worker that holds the lease, through the worker's `files` target (ADR 0067 §2). */
export function createGatewayLeaseFiles(options: GatewayLeaseFilesOptions): HttpLeaseFiles {
  return {
    handle: async (request, identity: Identity, lease, name, action = "file") => {
      const declared = request.headers.get("content-length");
      if (name !== undefined && declared !== null && Number(declared) > MAX_FILE_BYTES) {
        throw tooLarge(name, action);
      }
      const workerLeaseId = lease.workerLeaseId ?? lease.id;
      return answerCallerGone(request, async () => {
        const relayed = await options.relay(lease.workerId ?? "", {
          leaseId: workerLeaseId,
          request: workerRequest(request, workerLeaseId, name, action),
          target: "files",
          tenant: `${options.requesterPrefix}${identity.principal}`,
          ...(request.method === "PUT" && name !== undefined
            ? { upload: { name, silenceMs: options.silenceMs ?? UPLOAD_SILENCE_MS } }
            : {}),
        });
        const answer = withContentLength(
          await withCallersLeaseId(relayed, workerLeaseId, lease.id),
        );
        const download = request.method === "GET" || request.method === "HEAD";
        return download && name !== undefined && answer.ok ? asDownload(answer, name) : answer;
      });
    },
  };
}

// why: the relay rejects, and a refusal's body read fails after the head, with the caller's abort reason, which may be a bare string; a caller that left is answered 499 as a worker answers it.
async function answerCallerGone(
  request: Request,
  answer: () => Promise<Response>,
): Promise<Response> {
  try {
    return await answer();
  } catch (error: unknown) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
}

// why: thrown, not answered, so the HTTP layer writes the 413 through `errorResponse` and its `request` line names the code.
function tooLarge(name: string, action: "file" | "folder" | "push" | "pull"): DispatchError {
  return new DispatchError(
    "FILE_TOO_LARGE",
    action === "folder"
      ? `Folder ${name} is over the 2 GiB limit for one folder`
      : `File ${name} is over the 2 GiB limit for one file`,
    { name },
  );
}

function workerRequest(
  request: Request,
  workerLeaseId: string,
  name: string | undefined,
  action: "file" | "folder" | "push" | "pull",
): Request {
  const path = `/files/leases/${encodeURIComponent(workerLeaseId)}${
    name === undefined ? "" : `/${encodeURIComponent(name)}${action === "file" ? "" : `/${action}`}`
  }`;
  return new Request(`http://simlock-worker${path}`, {
    headers: request.headers,
    method: request.method,
    signal: request.signal,
    ...(request.body === null ? {} : { body: request.body, duplex: "half" }),
  } as RequestInit);
}

// why: the relay carries no `Content-Length`, so the worker sent the body's length under its own header and the gateway gives it back to the caller.
function withContentLength(answer: Response): Response {
  const length = answer.headers.get("simlock-content-length");
  if (length === null || !/^\d{1,16}$/.test(length)) return answer;
  const headers = new Headers(answer.headers);
  headers.set("content-length", length);
  return new Response(answer.body, { headers, status: answer.status });
}

// why: the relay passes on no worker's `Content-Disposition` here, so the gateway names the file itself, from the name the caller asked for.
function asDownload(answer: Response, name: string): Response {
  const headers = new Headers(answer.headers);
  headers.set("content-disposition", attachmentOf(name));
  return new Response(answer.body, { headers, status: answer.status });
}
