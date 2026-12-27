import { existsSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

import type { Clock, TimerHandle } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import { UnreadStreamError } from "./sse.js";

/**
 * why: Where `pnpm build` writes the console (ADR 0011 §2): `dist/ui`, beside this module's own
 * `dist/http`. Found from the module's URL, never from the working directory, so a daemon
 * started from anywhere serves the console it was built with.
 */
const BUILT_CONSOLE_ROOT = fileURLToPath(new URL("../ui", import.meta.url));

/** why: ADR 0011 §4: on every console response. `connect-src 'self'` is what keeps the browser
 * from sending anything to another host, whatever a dependency tries. */
export const CONSOLE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface HttpGatewayOptions {
  readonly host: string;
  readonly port: number;
  readonly logger: Logger;
  readonly consoleRoot?: string;
  /** why: the linger after an answer sent before its request body ended runs on it, so a test drives it with a fake clock. */
  readonly clock: Clock;
  /**
   * why: Called once, with the Node HTTP server, as soon as it exists (before it is listening).
   * ADR 0005 §4 puts the worker uplink on this same listener -- upgraded on `/v1/uplink` -- so
   * that the whole fleet has exactly one inbound port. The uplink adapter needs the server's
   * `upgrade` event to do that, and this is the only thing it needs; handing it the server
   * here keeps `HttpGateway` from growing any knowledge of WebSockets, uplinks, or workers.
   * A standalone worker upgrades lease sockets and the session path; a gateway also the uplink.
   * A worker that joined a gateway keeps HTTP off.
   */
  readonly onServerCreated?: (server: Server) => void;
}

/**
 * why: The one bit of `Hono` this file depends on -- deliberately structural (not `import
 * type { Hono } from "hono"`) so this class doesn't have to match `createHttpApp`'s
 * specific `Env` type parameter; `app.fetch` is exactly what `serve()` wants.
 */
export interface FetchApp {
  // why: `any` (not `unknown`) for `env`/`executionCtx` deliberately: Hono's own `fetch` types
  // them permissively per its `Env` type parameter, and this interface exists purely to
  // let any `Hono<...>` instance satisfy it regardless of that parameter -- `unknown`
  // here would make assignment fail on parameter contravariance instead.
  readonly fetch: (request: Request, env?: any, executionCtx?: any) => Response | Promise<Response>;
}

/**
 * why: ADR 0011 §3: the web console in front of `app.fetch`. `/v1` and everything under it goes to
 * the app untouched, so the API keeps its own auth, its own `404`s and its request log. Every
 * other path is the console's:
 *
 * - a `GET`/`HEAD` for a file in `root` serves that file;
 * - a `GET`/`HEAD` for a path with no file extension, outside `/assets/`, serves
 *   `index.html`, so a page URL survives a reload;
 * - anything else is `404`, so a missing asset is never answered with the page.
 *
 * Console files need no token -- they hold no data -- and never reach the app, so they are
 * not written to its request log: like `/v1/healthz`, they are anonymous, and logging them
 * would let anyone drive the log. When `root` holds no `index.html` (a TypeScript-only build),
 * this warns once and every console path answers `404`.
 */
export function withConsole(app: FetchApp, options: { root: string; logger: Logger }): FetchApp {
  const files = new Hono();
  if (existsSync(join(options.root, "index.html"))) {
    const page = serveStatic({ root: options.root, path: "index.html" });
    files.on(["GET", "HEAD"], "*", serveStatic({ root: options.root }), (c, next) =>
      isPagePath(c.req.path) ? page(c, next) : next(),
    );
  } else {
    options.logger.warn("The web console is not built; console paths answer 404", {
      root: options.root,
    });
  }
  return {
    fetch: async (request, env, executionCtx) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1" || pathname.startsWith("/v1/")) {
        return app.fetch(request, env, executionCtx);
      }
      return withConsoleHeaders(await files.fetch(request), pathname);
    },
  };
}

/**
 * why: Whether a path names a page (`/workers`) rather than a file (`/favicon.svg`). Nothing under
 * `/assets/` is a page: that directory holds only built files, which are cached for good, so
 * the page must never be answered there.
 */
function isPagePath(path: string): boolean {
  if (path.startsWith("/assets/")) return false;
  return !path.slice(path.lastIndexOf("/") + 1).includes(".");
}

/**
 * why: ADR 0011 §4: set on the finished response, after the file is read. Only a file actually
 * found under `/assets/` is cached for good -- its name carries a content hash -- while
 * `index.html`, every other file and every `404` is revalidated, so a new release shows on the
 * next load.
 */
function withConsoleHeaders(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  headers.set(
    "Cache-Control",
    response.ok && pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  );
  headers.set("Content-Security-Policy", CONSOLE_CONTENT_SECURITY_POLICY);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * why: The impure serve adapter -- the only file under `src/http` allowed to import
 * `@hono/node-server` (or any `node:http`); everything else stays a pure
 * `Request -> Response` function (see `app.ts`'s own comment). Wraps `serve()`/
 * `server.close()` behind `start`/`stop`.
 *
 * Tracks every accepted socket so `stop()` can force them closed: an SSE stream
 * (`GET /v1/lease-requests/:id/events`, `/v1/leases/:id/events`, `/v1/events/stream`)
 * never ends on its own from the server side, and `server.close()`'s callback only
 * fires once every open connection has ended -- without the destroy step below, a
 * single client that never disconnected would hang `daemon stop` forever.
 */
export class HttpGateway {
  readonly #app: FetchApp;
  readonly #host: string;
  readonly #port: number;
  readonly #logger: Logger;
  readonly #sockets = new Set<Socket>();
  readonly #onServerCreated: ((server: Server) => void) | undefined;
  readonly #consoleRoot: string;
  readonly #clock: Clock;
  #server: Server | undefined;

  constructor(app: FetchApp, options: HttpGatewayOptions) {
    this.#app = app;
    this.#host = options.host;
    this.#port = options.port;
    this.#logger = options.logger;
    this.#onServerCreated = options.onServerCreated;
    this.#consoleRoot = options.consoleRoot ?? BUILT_CONSOLE_ROOT;
    this.#clock = options.clock;
  }

  /** why: Resolves once listening, with the actual bound port (matches the configured one in v1, since port 0 is never used here). */
  start(): Promise<{ readonly port: number }> {
    // why: ADR 0011 §3: the console is served whenever HTTP is, in both modes; no key turns it off.
    const site = withConsole(this.#app, { logger: this.#logger, root: this.#consoleRoot });
    return new Promise((resolve, reject) => {
      let settled = false;
      const server = serve(
        {
          fetch: async (request, env) => abortOnBodyError(await site.fetch(request, env), env),
          hostname: this.#host,
          port: this.#port,
        },
        (info) => {
          if (settled) return;
          settled = true;
          this.#logger.info("HTTP gateway listening", { host: this.#host, port: info.port });
          resolve({ port: info.port });
        },
      ) as Server;
      // why: Only matters before "listening" fires -- e.g. EADDRINUSE. A post-listen socket
      // error is a per-connection concern, not a `start()` failure.
      server.once("error", (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
      server.on("connection", (socket: Socket) => {
        this.#sockets.add(socket);
        socket.once("close", () => this.#sockets.delete(socket));
      });
      // why: Node cuts any request that lasts over 300 s by default, which would cut a big upload that keeps moving; a stalled one is cut by the upload's own silence bound, and headers stay bounded by `headersTimeout`.
      server.requestTimeout = 0;
      server.on("request", (request: IncomingMessage, response: ServerResponse) => {
        if (hasBody(request)) boundUnreadBody(request, response, this.#clock);
      });
      this.#server = server;
      // why: Before `listening` fires deliberately: an upgrade cannot arrive until the server is
      // listening, and wiring it here means there is no window where a connection is accepted
      // with no `upgrade` handler attached.
      this.#onServerCreated?.(server);
    });
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    this.#server = undefined;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
      // why: Destroyed right after asking for the graceful close, not before: an ordinary
      // request already in flight gets to finish (its socket isn't in `#sockets` as
      // "still open" from the server's perspective any differently than an SSE one,
      // but it settles fast enough that the destroy below rarely if ever races it,
      // and a request abandoned mid-response is no worse than the daemon stopping
      // under it any other way). An SSE stream has no natural end to wait for.
      for (const socket of this.#sockets) socket.destroy();
    });
    this.#logger.info("HTTP gateway stopped", { host: this.#host, port: this.#port });
  }
}

// why: `requestTimeout = 0` removed Node's only bound on a request whose body never ends, so this is the one bound on what follows an answer sent before its body ended; without it a socket could hold unread bytes for good (https://github.com/callstackincubator/simlock/issues/1810).
const UNREAD_BODY_LINGER_MS = 2_000;

function hasBody(request: IncomingMessage): boolean {
  const { "content-length": length, "transfer-encoding": encoding } = request.headers;
  return encoding !== undefined || (length !== undefined && Number(length) !== 0);
}

// why: after an answer sent before its request body ended, the rest of the body is read and dropped for the linger, so the client can finish sending and read the answer: a socket closed with bytes unread is reset, and a reset takes an answer the client has not read yet.
// Node (after "connection: close") and the node adapter (after 500 ms or 64 MiB) would both close it sooner through the socket's `destroySoon`, so that waits for the body's end or the linger.
function boundUnreadBody(request: IncomingMessage, response: ServerResponse, clock: Clock): void {
  const { socket } = request;
  let timer: TimerHandle | undefined;
  let closing = false;
  const holdOpen = () => {
    if (request.complete || !response.writableFinished) {
      Socket.prototype.destroySoon.call(socket);
      return;
    }
    // why: only Node asks before the response has closed, for a connection that takes no further request; its client is told by the half-close. The adapter asks later, and that connection may still be reused.
    if (timer !== undefined) return;
    closing = true;
    socket.end();
  };
  const settle = () => {
    if (timer !== undefined) clock.cancel(timer);
    socket.off("close", settle);
    request.off("end", bodyEnded);
    if (socket.destroySoon === holdOpen) Reflect.deleteProperty(socket, "destroySoon");
  };
  const bodyEnded = () => {
    settle();
    if (closing) socket.destroySoon();
  };
  socket.destroySoon = holdOpen;
  socket.once("close", settle);
  response.once("close", () => {
    if (request.complete || socket.destroyed) {
      bodyEnded();
      return;
    }
    timer = clock.setTimer(UNREAD_BODY_LINGER_MS, () => {
      settle();
      if (closing || !request.complete) socket.destroy();
    });
    request.once("end", bodyEnded);
    // why: a body the app began to read keeps the web stream's listener, which pauses the request once its queue is full, so the rest would never be read.
    request.removeAllListeners("data");
    request.resume();
  });
}

// why: the node adapter answers a body that fails mid-stream by ending the response cleanly with an error line, so a client would take a cut-short download for a whole one; this makes the client see the failure.
function abortOnBodyError(response: Response, env: unknown): Response {
  const body = response.body;
  const outgoing = (env as { outgoing?: { socket?: Socket | null } } | undefined)?.outgoing;
  if (body === null || outgoing === undefined) return response;
  const reader = body.getReader();
  // why: a client that stopped reading pulls no more, so only `closed` tells this one in time, and only a destroyed socket lets go of what it was sent.
  reader.closed.catch((error: unknown) => {
    if (error instanceof UnreadStreamError) outgoing.socket?.destroy();
  });
  const guarded = new ReadableStream<Uint8Array>({
    cancel: (reason) => reader.cancel(reason),
    pull: async (controller) => {
      try {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch {
        // why: a client told "connection: close" takes a socket closed mid-chunk for the end of the body, so an invalid chunk header goes first.
        outgoing.socket?.end("!\r\n");
        controller.close();
      }
    },
  });
  return new Response(guarded, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}
