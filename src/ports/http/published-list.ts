export interface PublishedListRequest {
  readonly url: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface WholeListRequest extends PublishedListRequest {
  readonly maxBytes: number;
  /** why: the `ETag` of the copy the caller holds, so an unchanged list is not sent again. */
  readonly etag?: string | undefined;
}

export interface FileRangeRequest extends PublishedListRequest {
  readonly start: number;
  /** why: exclusive, and never past `totalBytes`. */
  readonly end: number;
  /** why: the length the caller believes the file has; a server that names another one is not serving that file. */
  readonly totalBytes: number;
}

export type PublishedListAnswer =
  | { readonly unchanged: true }
  | { readonly unchanged: false; readonly body: Uint8Array; readonly etag?: string };

/**
 * why: ADR 0148 §4: reads what Apple and Google publish. A request carries no credential and nothing
 * about the machine or its user, follows no redirect, and is bounded in time and length; an answer
 * that is not exactly what was asked for rejects.
 */
export interface PublishedListReader {
  read(request: WholeListRequest): Promise<PublishedListAnswer>;
  readRange(request: FileRangeRequest): Promise<Uint8Array>;
}

const MAX_ETAG_LENGTH = 256;

export class FetchPublishedListReader implements PublishedListReader {
  async read(request: WholeListRequest): Promise<PublishedListAnswer> {
    const response = await get(
      request,
      request.etag === undefined ? {} : { "if-none-match": request.etag },
    );
    if (response.status === 304 && request.etag !== undefined) {
      await response.body?.cancel();
      return { unchanged: true };
    }
    await requireStatus(response, 200);
    const body = await readCapped(response, request.maxBytes);
    const etag = response.headers.get("etag");
    return {
      body,
      unchanged: false,
      ...(etag === null || etag.length > MAX_ETAG_LENGTH ? {} : { etag }),
    };
  }

  async readRange(request: FileRangeRequest): Promise<Uint8Array> {
    const last = request.end - 1;
    const response = await get(request, {
      range: `bytes=${String(request.start)}-${String(last)}`,
    });
    // why: a server that ignores the range answers 200 with the whole file, gigabytes of it.
    await requireStatus(response, 206);
    const expected = `bytes ${String(request.start)}-${String(last)}/${String(request.totalBytes)}`;
    if (response.headers.get("content-range") !== expected) {
      await response.body?.cancel();
      throw new Error("The answer is not the range that was asked for");
    }
    const length = request.end - request.start;
    const body = await readCapped(response, length);
    if (body.length !== length) throw new Error("The answer is shorter than its range");
    return body;
  }
}

function get(
  request: PublishedListRequest,
  headers: Readonly<Record<string, string>>,
): Promise<Response> {
  return fetch(request.url, {
    credentials: "omit",
    headers,
    redirect: "error",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]),
  });
}

async function requireStatus(response: Response, status: number): Promise<void> {
  if (response.status === status) return;
  await response.body?.cancel();
  throw new Error(`The server answered HTTP ${String(response.status)}`);
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) return Buffer.concat(chunks);
    total += step.value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`The answer is longer than ${String(maxBytes)} bytes`);
    }
    chunks.push(step.value);
  }
}

/** why: a file of gigabytes is scripted by its length and its last bytes, all a range read of its end asks for. */
export interface FakePublishedFile {
  readonly totalBytes: number;
  readonly tail: Uint8Array;
}

export class FakePublishedListReader implements PublishedListReader {
  readonly requests: { readonly url: string; readonly etag?: string; readonly range?: string }[] =
    [];
  /** why: `silent` never answers, so only the caller's own bound or its signal ends the call; a URL with no entry rejects, as an unreachable host does. */
  readonly lists = new Map<string, { readonly body: string; readonly etag?: string } | "silent">();
  readonly files = new Map<string, FakePublishedFile>();

  async read(request: WholeListRequest): Promise<PublishedListAnswer> {
    const { etag, url } = request;
    this.requests.push({ url, ...(etag === undefined ? {} : { etag }) });
    const list = this.lists.get(url);
    if (list === undefined) throw new Error(`no answer scripted for ${url}`);
    if (list === "silent") return aborted(request.signal);
    if (list.etag !== undefined && list.etag === etag) return { unchanged: true };
    if (list.body.length > request.maxBytes) throw new Error("The answer is too long");
    return {
      body: Buffer.from(list.body),
      unchanged: false,
      ...(list.etag === undefined ? {} : { etag: list.etag }),
    };
  }

  async readRange(request: FileRangeRequest): Promise<Uint8Array> {
    const { end, start, totalBytes, url } = request;
    this.requests.push({ range: `${String(start)}-${String(end)}`, url });
    const file = this.files.get(url);
    if (file === undefined) throw new Error(`no file scripted for ${url}`);
    if (file.totalBytes !== totalBytes) throw new Error("The answer is not the range asked for");
    // why: the bytes before the scripted end are the packed files, which nothing reads: zeros here.
    const answer = new Uint8Array(end - start);
    const tailStart = totalBytes - file.tail.length;
    const from = Math.max(start, tailStart);
    if (from < end) answer.set(file.tail.subarray(from - tailStart, end - tailStart), from - start);
    return answer;
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = (): void => reject(new Error("The read was ended"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}
