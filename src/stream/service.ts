import { setTimerAt, type Clock } from "../ports/clock/index.js";
import type { CapturedStream } from "./feed.js";
import type { StreamCaller } from "./caller.js";
import { noSuchStream, StreamRefusalError, viewerGone } from "./refusal.js";
import { errorMessage } from "../shared/error-message/index.js";

// why: a stream is asked for by the device it films; `workerId` is absent on the relay door, where the
// gateway has already chosen the worker.
export type StreamTarget = DeviceStreamTarget | LeaseStreamTarget;

export interface DeviceStreamTarget {
  readonly deviceId: string;
  readonly workerId?: string;
  readonly leaseId?: undefined;
  readonly workerLeaseId?: undefined;
}

// why: a lease's stream is asked for by the lease; the caller's right to it was settled by the HTTP
// layer's lease lookup, so a link never checks an owner. `workerLeaseId` is the worker's own id for a
// lease a gateway names by its own.
export interface LeaseStreamTarget {
  readonly leaseId: string;
  readonly workerId?: string;
  readonly workerLeaseId?: string;
  readonly deviceId?: undefined;
}

// why: the header a worker's answer carries to promise a key frame at least every 5 s, the only thing
// that lets a gateway share one relay between viewers.
export const KEYFRAME_HEADER = "simlock-stream-keyframe-ms";
export const KEYFRAME_PROMISE_MS = 5000;

export interface StreamLink {
  serve(target: StreamTarget, caller: StreamCaller, signal: AbortSignal): Promise<CapturedStream>;
}

export interface StreamServiceOptions {
  readonly link: StreamLink;
  // why: the clock an `expiresAt` deadline runs on; a door with none cannot end a stream at a time.
  readonly clock?: Clock;
  // why: on for a worker, whose captures send a key frame at least every 5 s; a gateway makes no such promise
  // of its own, so its answer to a viewer never carries the header.
  readonly promisesKeyframes?: boolean;
  readonly logger?: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export function streamTargetOf(pathname: string): StreamTarget | undefined {
  const device = /^\/v1\/stream\/workers\/([^/]+)\/devices\/([^/]+)$/.exec(pathname);
  if (device?.[1] === undefined || device[2] === undefined) return undefined;
  const workerId = decoded(device[1]);
  const deviceId = decoded(device[2]);
  return workerId === undefined || deviceId === undefined ? undefined : { deviceId, workerId };
}

export function relayedDeviceTargetOf(pathname: string): StreamTarget | undefined {
  const encoded = /^\/stream\/devices\/([^/]+)$/.exec(pathname)?.[1];
  const deviceId = encoded === undefined ? undefined : decoded(encoded);
  return deviceId === undefined ? undefined : { deviceId };
}

export function relayedLeaseTargetOf(pathname: string): StreamTarget | undefined {
  const encoded = /^\/stream\/leases\/([^/]+)$/.exec(pathname)?.[1];
  const leaseId = encoded === undefined ? undefined : decoded(encoded);
  return leaseId === undefined ? undefined : { leaseId };
}

function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

export async function handleStreamRequest(
  options: StreamServiceOptions,
  request: Request,
  caller: StreamCaller,
  target: StreamTarget | undefined,
  ends: StreamEnds = {},
): Promise<Response> {
  if (target === undefined) return refusalResponse(noSuchStream());
  if (request.method !== "GET") {
    // why: 405 rather than a 404 for a path that does exist -- a caller that posted to a stream is one
    // command away from the right ask, and "no such thing" would send it looking elsewhere.
    return refusalResponse(
      new StreamRefusalError(405, "BAD_REQUEST", "A stream is read, not written"),
    );
  }

  let stream: CapturedStream;
  try {
    stream = await options.link.serve(target, caller, request.signal);
  } catch (error) {
    const refusal =
      error instanceof StreamRefusalError
        ? error
        : request.signal.aborted
          ? viewerGone()
          : new StreamRefusalError(500, "INTERNAL", errorMessage(error));
    options.logger?.warn("Screen stream refused", {
      ...targetFields(target),
      code: refusal.code,
      message: refusal.message,
    });
    return refusalResponse(refusal);
  }

  options.logger?.info("Screen stream opened", {
    codec: stream.meta.codec,
    height: stream.meta.height,
    ...targetFields(target),
    width: stream.meta.width,
  });
  return streamResponse(
    endingWithIdentity(stream, options.clock, ends),
    options.promisesKeyframes === true,
  );
}

// why: a stream opened by an identity that expires (a sign-in proxy's, or a token made with an expiry) ends then, as the event streams do,
// so a person whose access was removed does not keep watching; one whose token is revoked ends at once.
export interface StreamEnds {
  readonly expiresAt?: number | undefined;
  readonly onRevoked?: ((end: () => void) => () => void) | undefined;
}

function endingWithIdentity(
  stream: CapturedStream,
  clock: Clock | undefined,
  { expiresAt, onRevoked }: StreamEnds,
): CapturedStream {
  if (onRevoked === undefined && (clock === undefined || expiresAt === undefined)) return stream;
  const reader = stream.body.getReader();
  let ended = false;
  let cancelTimer: (() => void) | undefined;
  let forget: (() => void) | undefined;
  const stop = () => {
    ended = true;
    cancelTimer?.();
    forget?.();
  };
  const body = new ReadableStream<Uint8Array>({
    cancel: async (reason) => {
      stop();
      await reader.cancel(reason).catch(() => undefined);
    },
    async pull(controller) {
      try {
        const step = await reader.read();
        if (ended) return;
        if (step.done) {
          stop();
          controller.close();
        } else controller.enqueue(step.value);
      } catch (error) {
        if (ended) return;
        stop();
        controller.error(error);
      }
    },
    start(controller) {
      const end = () => {
        if (ended) return;
        stop();
        void reader.cancel().catch(() => undefined);
        controller.close();
      };
      if (clock !== undefined && expiresAt !== undefined) {
        cancelTimer = setTimerAt(clock, expiresAt, end);
      }
      forget = onRevoked?.(end);
    },
  });
  return { ...stream, body };
}

export function streamResponse(stream: CapturedStream, promisesKeyframes = false): Response {
  const { meta } = stream;
  // why: the codec and size are headers as well as the body's first frame, because a browser must
  // decide how to read a body before it has read any of it, and because a gateway reads the headers
  // first, before it has any frame to read.
  return new Response(stream.body, {
    headers: {
      "cache-control": "no-store",
      "content-type": `application/vnd.simlock.stream+${meta.codec}`,
      "simlock-stream-codec": meta.codec,
      "simlock-stream-fps": String(meta.fps),
      "simlock-stream-height": String(meta.height),
      "simlock-stream-width": String(meta.width),
      ...(promisesKeyframes ? { [KEYFRAME_HEADER]: String(KEYFRAME_PROMISE_MS) } : {}),
    },
    status: 200,
  });
}

function targetFields(target: StreamTarget): Record<string, unknown> {
  return { deviceId: target.deviceId, leaseId: target.leaseId, workerId: target.workerId };
}

// why: one body shape for every refusal this route can make -- `{ "error": { "code", "message" } }`,
// the shape every other route answers with -- so a client that reads `error.code` needs no special
// case for a stream that never started, and a gateway can forward a worker's code unchanged.
function refusalResponse(refusal: StreamRefusalError): Response {
  return json(refusal.status, { error: { code: refusal.code, message: refusal.message } });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}
