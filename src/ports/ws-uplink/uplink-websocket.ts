/**
 * why: The WebSocket adapters behind the uplink port (`../link/uplink.ts`) -- imports `ws` statically.
 * It sits in the `ws-uplink` family, which processes that never open an uplink (the CLI, the MCP
 * server) never import.
 *
 * Why `ws` at all: Node 22 ships a WebSocket *client* and no server, so the gateway's half needs
 * it, and the join token and the worker id both travel in headers at upgrade time (ADR 0005 §4).
 * Node's client can set headers too; `ws` is chosen for this client because it exposes a refused
 * upgrade's status and body and every ping, which Node's client hides. `ws` is pinned to an exact
 * version in package.json.
 *
 * The gateway's half is deliberately `noServer: true`: the uplink lives on the gateway's
 * *existing* HTTP listener, upgraded on `/v1/uplink`, so the whole fleet still has exactly one
 * inbound port (ADR 0005 decision 1). Authentication happens at upgrade, before any WebSocket
 * exists -- a request without a recognized `worker`-role bearer token gets a plain `401` and
 * its socket destroyed, so an unauthenticated peer never reaches the daemon protocol.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer, type RawData } from "ws";

import { subscribeListener } from "../link/index.js";
import { respondAndDestroy } from "./upgrade-router.js";
import {
  resolveUplinkUrl,
  uplinkOutcome,
  uplinkTokenId,
  UPLINK_PATH,
  UplinkError,
  WORKER_ID_HEADER,
  WORKER_LABEL_HEADER,
  type UplinkConnector,
  type UplinkDialOptions,
  type UplinkHandlers,
  type UplinkListener,
  type UplinkListenerFactory,
  type UplinkTransportConnection,
} from "../link/index.js";
import { errorMessage } from "../../shared/error-message/index.js";

/** why: a ping that finds no pong since the previous one terminates the link, so a gateway that
 * vanished without closing is noticed within two of these. */
export const UPLINK_PING_INTERVAL_MS = 15_000;

/** why: a dial into a host that drops packets would otherwise wait for the OS connect timeout
 * (about 75s on macOS) before the next backoff step. */
const UPLINK_HANDSHAKE_TIMEOUT_MS = 10_000;

/** why: `ws` waits 30 s for a silent peer's close frame, and the open socket keeps a stopped daemon's process for as long. */
export const UPLINK_CLOSE_TIMEOUT_MS = 2_000;

function rawBytes(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
}

class WebSocketUplinkConnection implements UplinkTransportConnection {
  readonly #socket: WebSocket;
  readonly #dataListeners = new Set<(chunk: string) => void>();
  readonly #closeListeners = new Set<() => void>();
  readonly #errorListeners = new Set<(error: Error) => void>();
  /**
   * why: Frames that arrived before anything subscribed. A real socket buffers what is sent to it
   * until someone reads; `ws` does not -- it emits `message` events, and one emitted with no
   * listener attached is simply gone.
   *
   * That gap is not theoretical here, it is the normal case: over the uplink the *gateway*
   * speaks first (ADR 0005 §5), so its `hello` can be delivered in the same tick as the
   * WebSocket's `open` -- before the worker's `DaemonServer` has been handed the connection and
   * subscribed. Losing it deadlocks the link: the gateway waits forever for a reply to a frame
   * the worker never saw. Buffering until the first `onData` makes this adapter behave the way
   * every other `IpcConnection` in the tree already does.
   */
  readonly #pending: string[] = [];
  readonly #binaryListeners = new Set<(bytes: Uint8Array) => void>();
  readonly #sentListeners = new Set<() => void>();
  #closed = false;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      const bytes = rawBytes(data);
      if (isBinary) {
        // why: with no listener the message is dropped, so nothing piles up before a link subscribes.
        for (const listener of this.#binaryListeners) listener(bytes);
        return;
      }
      const chunk = bytes.toString("utf8");
      if (this.#dataListeners.size === 0) {
        this.#pending.push(chunk);
        return;
      }
      for (const listener of this.#dataListeners) listener(chunk);
    });
    socket.on("close", () => this.#markClosed());
    socket.on("error", (error: Error) => {
      for (const listener of this.#errorListeners) listener(error);
      this.#markClosed();
    });
  }

  // why: a socket whose peer has begun to close drops every write from then on, some time before its `close` event; what looks sent on it is not.
  get closed(): boolean {
    return this.#closed || this.#socket.readyState !== WebSocket.OPEN;
  }

  onData(listener: (chunk: string) => void): () => void {
    const unsubscribe = subscribeListener(this.#dataListeners, listener);
    if (this.#pending.length > 0) {
      const buffered = this.#pending.splice(0);
      for (const chunk of buffered) listener(chunk);
    }
    return unsubscribe;
  }

  onClose(listener: () => void): () => void {
    if (this.#closed) {
      listener();
      return () => {};
    }
    return subscribeListener(this.#closeListeners, listener);
  }

  onError(listener: (error: Error) => void): () => void {
    return subscribeListener(this.#errorListeners, listener);
  }

  get unsentBytes(): number {
    return this.#socket.bufferedAmount;
  }

  onBinary(listener: (bytes: Uint8Array) => void): () => void {
    return subscribeListener(this.#binaryListeners, listener);
  }

  onSent(listener: () => void): () => void {
    return subscribeListener(this.#sentListeners, listener);
  }

  async writeBinary(bytes: Uint8Array): Promise<void> {
    if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) return;
    await new Promise<void>((resolve) => {
      this.#socket.send(bytes, { binary: true }, () => {
        for (const listener of this.#sentListeners) listener();
        resolve();
      });
    });
  }

  async write(contents: string): Promise<void> {
    if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) return;
    await new Promise<void>((resolve) => {
      // why: Resolving on the send callback (rather than fire-and-forget) keeps `write`'s contract
      // the same as the unix-socket adapter's: the caller may await a frame actually leaving.
      // A send error is not rethrown -- the `error` event above already reports it to every
      // listener, and a rejected `write` would tear down a caller that has nothing to do
      // about it.
      this.#socket.send(contents, () => {
        for (const listener of this.#sentListeners) listener();
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    const socket = this.#socket;
    const timer = setTimeout(() => socket.terminate(), UPLINK_CLOSE_TIMEOUT_MS);
    socket.once("close", () => clearTimeout(timer));
    socket.close();
    this.#markClosed();
  }

  #markClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of this.#closeListeners) listener();
  }
}

/**
 * why: The gateway's half. `listen()` records the handlers; `attach(server)` wires the HTTP
 * server's `upgrade` event. The split exists because the HTTP server is created after this
 * factory (see `src/daemon/main.ts`), and a listener that silently did nothing until some
 * other call arrived would be a worse contract than one that names the call that wires it.
 */
export class WebSocketUplinkListenerFactory implements UplinkListenerFactory {
  readonly #server = new WebSocketServer({ maxPayload: UPLINK_MAX_MESSAGE_BYTES, noServer: true });
  #handlers: UplinkHandlers | undefined;
  #detach: (() => void) | undefined;
  readonly #links = new Map<string, WebSocketUplinkConnection>();

  /** why: test-only, closes one worker's socket from the gateway side, as a network drop does. */
  async closeWorkerLink(workerId: string): Promise<void> {
    await this.#links.get(workerId)?.close();
  }

  async listen(handlers: UplinkHandlers): Promise<UplinkListener> {
    this.#handlers = handlers;
    return {
      close: async () => {
        this.#handlers = undefined;
        this.#detach?.();
        this.#detach = undefined;
        await new Promise<void>((resolve) => this.#server.close(() => resolve()));
      },
    };
  }

  attach(server: Server): void {
    const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(request, socket, head);
    };
    server.on("upgrade", onUpgrade);
    this.#detach = () => {
      server.off("upgrade", onUpgrade);
    };
  }

  // why: public so the upgrade router, which owns the server's one `upgrade` listener, hands this
  // factory the requests for `/v1/uplink` exactly as `attach` does.
  async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // why: a client that resets while `authenticate` is pending would emit `error` on a raw socket nothing listens to yet, and that ends the process; `ws` takes the socket's errors over once it upgrades.
    socket.on("error", () => undefined);
    const handlers = this.#handlers;
    if (handlers === undefined) {
      // why: Nothing is listening for uplinks (a daemon mid-shutdown): refuse rather than leave the
      // socket hanging half-upgraded.
      respondAndDestroy(socket, 404, "Not Found");
      return;
    }
    if (!isUplinkPath(request.url)) {
      respondAndDestroy(socket, 404, "Not Found");
      return;
    }
    const rawWorkerId = headerValue(request, WORKER_ID_HEADER);
    if (rawWorkerId === undefined) {
      respondAndDestroy(socket, 400, "Bad Request");
      return;
    }
    // why: P3: truncated before anything else touches it, which bounds the *size* of a flood -- one
    // claimed id or label, up to Node's header budget (~16 KB), times the ring buffer's capacity
    // -- not the flood itself. Both fields below reach the gateway's event bus (`worker.rejected`
    // on the refusal path below, and a real `worker.connected` past authentication) *before* any
    // credential has been proven -- `GET /v1/uplink` needs no token to supply either -- and the
    // bus does no payload validation of its own. The other half of the harm this guards against
    // -- a loop of refused dials evicting every real fact an operator comes to `simlock events`
    // for, including the very `worker.connected`/`worker.disconnected` lines explaining the
    // outage they are debugging, since the buffer is bounded by count, not bytes -- is P-2's:
    // `GatewayService#recordRejection` coalesces repeated refusals into one event per window.
    const workerId = rawWorkerId.slice(0, MAX_CLAIMED_FIELD_LENGTH);
    // why: Decoded before authentication, not after: a dial that fails the credential check still
    // claimed this identity in its headers, and ADR 0005 §22's `worker.rejected` reports
    // whatever a refused peer claimed rather than nothing at all.
    const label = decodeLabel(headerValue(request, WORKER_LABEL_HEADER));
    const claimed = { workerId, ...(label === undefined ? {} : { label }) };
    let result: Awaited<ReturnType<UplinkHandlers["authenticate"]>>;
    try {
      result = await handlers.authenticate(bearerToken(request), claimed);
    } catch {
      // why: A token store that cannot be read is not an authenticated peer.
      result = "unauthenticated";
    }
    const outcome = uplinkOutcome(result);
    if (outcome !== "accept") {
      // why: 401 for a token the gateway does not know, 403 for a real token that may not open
      // this uplink: the wrong role, or pinned to another worker (ADR 0005 §25).
      if (outcome === "unauthenticated") respondAndDestroy(socket, 401, "Unauthorized");
      else respondAndDestroy(socket, 403, "Forbidden");
      return;
    }
    const tokenId = uplinkTokenId(result);
    this.#server.handleUpgrade(request, socket, head, (client) => {
      const connection = new WebSocketUplinkConnection(client);
      this.#links.set(workerId, connection);
      connection.onClose(() => {
        if (this.#links.get(workerId) === connection) this.#links.delete(workerId);
      });
      handlers.accept({
        connection,
        workerId,
        ...(label === undefined ? {} : { label }),
        ...(tokenId === undefined ? {} : { tokenId }),
      });
    });
  }
}

export class WebSocketUplinkConnector implements UplinkConnector {
  readonly #handshakeTimeoutMs: number;

  /** why: `handshakeTimeoutMs` exists so a test can see the dial give up without waiting the
   * real `UPLINK_HANDSHAKE_TIMEOUT_MS`; production passes nothing. */
  constructor(options: { readonly handshakeTimeoutMs?: number } = {}) {
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? UPLINK_HANDSHAKE_TIMEOUT_MS;
  }

  async connect(options: UplinkDialOptions): Promise<UplinkTransportConnection> {
    const socket = new WebSocket(resolveUplinkUrl(options.url), {
      handshakeTimeout: this.#handshakeTimeoutMs,
      headers: {
        ...options.headers,
        authorization: `Bearer ${options.token}`,
        [WORKER_ID_HEADER]: options.workerId,
        ...(options.label === undefined
          ? {}
          : { [WORKER_LABEL_HEADER]: encodeURIComponent(options.label) }),
      },
    });
    // why: Wrapped *before* awaiting `open`, not after: the gateway speaks first over an uplink, and
    // its `hello` can be emitted in the same tick the socket opens. The wrapper's `message`
    // listener has to be attached by then, or that frame is lost and the link deadlocks (see
    // `WebSocketUplinkConnection#pending`).
    const connection = new WebSocketUplinkConnection(socket);
    try {
      await waitForOpen(socket);
    } catch (error: unknown) {
      socket.terminate();
      throw error;
    }
    watchLiveness(socket);
    return connection;
  }
}

/** why: over the uplink only the gateway writes, so a worker whose gateway vanished sees no
 * `close` unless it pings; terminating makes the `close` that drives `GatewayUplink`'s redial. */
function watchLiveness(socket: WebSocket): void {
  let awaitingPong = false;
  socket.on("pong", () => {
    awaitingPong = false;
  });
  const timer = setInterval(() => {
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    socket.ping();
  }, UPLINK_PING_INTERVAL_MS);
  timer.unref();
  socket.once("close", () => clearInterval(timer));
}

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(toUplinkError(error));
    };
    // why: `ws` emits this instead of `error` when the handshake gets an HTTP response -- which is
    // exactly what a refused join token looks like (401). Without it, a revoked token would be
    // indistinguishable from an unreachable gateway in the worker's log.
    const onUnexpectedResponse = (_request: unknown, response: IncomingMessage) => {
      cleanup();
      const status = response.statusCode ?? 0;
      reject(
        new UplinkError(
          status === 401 || status === 403 ? "rejected" : "unknown",
          `The gateway refused the uplink with HTTP ${String(status)}`,
          undefined,
          status,
        ),
      );
    };
    const cleanup = () => {
      socket.off("open", onOpen);
      socket.off("error", onError);
      socket.off("unexpected-response", onUnexpectedResponse);
    };
    socket.on("open", onOpen);
    socket.on("error", onError);
    socket.on("unexpected-response", onUnexpectedResponse);
  });
}

function toUplinkError(error: unknown): UplinkError {
  if (error instanceof UplinkError) return error;
  const code = (error as { code?: unknown } | undefined)?.code;
  const unreachable =
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EHOSTUNREACH" ||
    code === "ETIMEDOUT";
  return new UplinkError(unreachable ? "unreachable" : "unknown", dialMessage(error), error);
}

/** why: a name with an IPv4 and an IPv6 address, such as `localhost`, fails with an `AggregateError` whose own message is empty; what went wrong is in the errors it holds. */
function dialMessage(error: unknown): string {
  const message = errorMessage(error);
  if (message !== "" || !(error instanceof AggregateError)) return message;
  return error.errors.map(errorMessage).join("; ");
}

function isUplinkPath(url: string | undefined): boolean {
  if (url === undefined) return false;
  const [path] = url.split("?");
  return path === UPLINK_PATH;
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first === "" ? undefined : first;
}

function bearerToken(request: IncomingMessage): string | undefined {
  const header = headerValue(request, "authorization");
  if (header === undefined || !header.startsWith("Bearer ")) return undefined;
  const secret = header.slice("Bearer ".length).trim();
  return secret === "" ? undefined : secret;
}

/** why: P3: how long a claimed `workerId` or decoded label is allowed to be before either reaches
 * anything -- the event bus (`worker.rejected`, `worker.connected`), a view, or the drain store.
 * Comfortably longer than any real hostname or label an operator would set, far short of the
 * ~16 KB a raw header can carry. */
const MAX_CLAIMED_FIELD_LENGTH = 128;

export const UPLINK_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/** why: Control characters (C0 and DEL), the one thing worth rejecting a label outright for rather
 * than just truncating -- a raw header value the gateway's own JSON logging already renders
 * safely (`writeResult` JSON-encodes; terminal escapes are not the concern here), but a
 * multi-line or unreadable "machine name" in `simlock worker list` and `simlock events` is not
 * something worth keeping even truncated. */
// oxlint-disable-next-line no-control-regex -- matching control characters is the whole point.
const NON_PRINTABLE = /[\u0000-\u001f\u007f]/;

function decodeLabel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded === "" || NON_PRINTABLE.test(decoded)) return undefined;
    return decoded.slice(0, MAX_CLAIMED_FIELD_LENGTH);
  } catch {
    // why: A label is cosmetic; a malformed encoding drops it rather than refusing the uplink.
    return undefined;
  }
}
