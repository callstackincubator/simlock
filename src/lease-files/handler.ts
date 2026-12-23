import { ERROR_TABLE } from "../contract/errors/index.js";
import { LeaseFilesError } from "./errors.js";
import { BodyCutError } from "./guarded-body.js";
import type { LeaseFolders } from "./store.js";
import { attachmentOf, requireFileName } from "./names.js";
import { parsePull, parsePush } from "./push-request.js";
import { parseRange } from "./range.js";
import type { LeaseFileView, LeaseFilesAction, LeaseFilesGrant, LeaseFilesLease } from "./types.js";

export async function handleRequest(
  store: LeaseFolders,
  request: Request,
  lease: Pick<LeaseFilesLease, "id">,
  name: string | undefined,
  action: LeaseFilesAction,
): Promise<Response> {
  try {
    return await serve(store, request, lease, name, action);
  } catch (error: unknown) {
    // why: a caller that went away mid-upload cannot be answered, and is no fault of the daemon's.
    if (error instanceof BodyCutError) return new Response(null, { status: 499 });
    if (!(error instanceof LeaseFilesError)) throw error;
    const refusal: LeaseFilesError = error;
    return Response.json(
      { error: { code: refusal.code, message: refusal.message, ...refusal.details } },
      { status: ERROR_TABLE[refusal.code].httpStatus },
    );
  }
}

async function serve(
  store: LeaseFolders,
  request: Request,
  lease: Pick<LeaseFilesLease, "id">,
  name: string | undefined,
  action: LeaseFilesAction,
): Promise<Response> {
  const grant = store.findGrant(lease.id);
  if (grant === undefined) {
    throw new LeaseFilesError("UNKNOWN_LEASE", `Unknown lease: ${lease.id}`, {
      leaseId: lease.id,
    });
  }
  if (name === undefined) return Response.json({ files: await store.list(grant) });
  requireFileName(name);
  if (action === "push") return servePush(store, request, grant, name);
  if (action === "pull") return servePull(store, request, grant, name);
  if (request.method === "PUT") return serveUpload(store, request, grant, name, action);
  if (action === "folder") {
    if (request.method !== "GET") {
      throw new LeaseFilesError("BAD_REQUEST", "Not a lease files path", {});
    }
    return serveFolder(name, await store.openFolder(grant, name));
  }
  if (request.method === "DELETE") {
    await store.remove(grant, name);
    return new Response(null, { status: 204 });
  }
  return serveFile(request, name, await store.openFile(grant, name));
}

async function serveUpload(
  store: LeaseFolders,
  request: Request,
  grant: LeaseFilesGrant,
  name: string,
  action: LeaseFilesAction,
): Promise<Response> {
  const body = request.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const length = contentLengthOf(request);
  return Response.json(
    action === "folder"
      ? await store.putFolder(grant, name, body, length)
      : await store.put(grant, name, body, length),
    { status: 201 },
  );
}

async function servePush(
  store: LeaseFolders,
  request: Request,
  grant: LeaseFilesGrant,
  name: string,
): Promise<Response> {
  const target = await parsePush(request);
  await store.push(grant, name, target);
  return Response.json({ app: target.app, name, to: target.to });
}

async function servePull(
  store: LeaseFolders,
  request: Request,
  grant: LeaseFilesGrant,
  name: string,
): Promise<Response> {
  const target = await parsePull(request);
  return Response.json(await store.pull(grant, name, target), { status: 201 });
}

function serveFolder(name: string, tar: ReadableStream<Uint8Array>): Response {
  return new Response(tar, {
    headers: {
      "cache-control": "no-store",
      "content-disposition": attachmentOf(name),
      "content-type": "application/octet-stream",
    },
  });
}

async function serveFile(request: Request, name: string, file: LeaseFileView): Promise<Response> {
  const answer = parseRange(request.headers.get("range"), file.size);
  if (answer.kind === "unsatisfiable") {
    await file.close();
    return new Response(null, {
      headers: { "content-range": `bytes */${String(file.size)}` },
      status: 416,
    });
  }
  const [start, end] = answer.kind === "range" ? [answer.start, answer.end] : [0, file.size - 1];
  const length = String(answer.kind === "range" ? end - start + 1 : file.size);
  // why: a HEAD gets a GET's headers and no body, and a body nobody reads would keep the file open.
  const head = request.method === "HEAD";
  if (head) await file.close();
  const body = head ? null : file.read(answer.kind === "range" ? { end, start } : undefined);
  return new Response(body, {
    headers: {
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "content-disposition": attachmentOf(name),
      "content-length": length,
      ...(answer.kind === "range"
        ? { "content-range": `bytes ${String(start)}-${String(end)}/${String(file.size)}` }
        : {}),
      "content-type": "application/octet-stream",
      "simlock-content-length": length,
    },
    status: answer.kind === "range" ? 206 : 200,
  });
}

function contentLengthOf(request: Request): number | undefined {
  const header = request.headers.get("content-length");
  if (header === null) return undefined;
  if (!/^\d+$/.test(header)) {
    throw new LeaseFilesError("BAD_REQUEST", "Content-Length must be a non-negative integer", {});
  }
  return Number(header);
}
