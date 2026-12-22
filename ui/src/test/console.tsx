import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";

import { App } from "../app/app";
import { createApiClient, type Fetch } from "../data/api";
import { createPreferences } from "../data/preferences";
import { createSession } from "../data/session";
import { NOW } from "./fixtures";

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: unknown;
  // why: a call the console aborts (a picture it stops watching) is the console's own act, so a
  // test can see it.
  readonly signal?: AbortSignal;
  // why: the token the call carried, so a daemon-like answer can depend on who asks.
  readonly bearer?: string;
}

export interface Answer {
  readonly status?: number;
  // why: bytes are sent as they are, as a screen stream's frames are; anything else is JSON.
  readonly body?: unknown;
  readonly etag?: string;
}

export type Handler = Answer | ((call: Call) => Answer | Promise<Answer>);

// why: a key is `"GET /v1/workers"` or just `"/v1/workers"` (a GET); a `*` stands for one path
// segment, so `"POST /v1/workers/*/drain"` answers every worker's drain.
export type Routes = Readonly<Record<string, Handler>>;

const STREAM = "/v1/events/stream";

// why: what a daemon with nothing on it answers, so a test names only the routes its page reads.
const EMPTY: Routes = {
  "/v1/baselines": { body: { baselines: [] } },
  "/v1/events": { body: { events: [] } },
  "/v1/inbox": { body: { items: [] } },
  "/v1/lease-requests": { body: { requests: [] } },
  "/v1/leases": { body: { leases: [] } },
  "/v1/tokens": { body: { tokens: [] } },
  "/v1/workers": { body: { workers: [] } },
};

export interface ConsoleOptions {
  readonly path?: string;
  readonly routes?: Routes;
  // why: the token the browser already holds; `null` is a visitor who must sign in.
  readonly token?: string | null;
  readonly role?: "admin" | "viewer";
  readonly mode?: "gateway" | "worker";
  readonly daemon?: Readonly<Record<string, unknown>>;
  // why: a test that lets minutes pass (a poll, an idle window) fakes the timers too; every other
  // test keeps real ones and a fixed `Date`.
  readonly fakeTimers?: boolean;
  // why: the page reload the session asks for when a proxy session ends; a test sees it called.
  readonly reload?: () => void;
}

const TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;

function matches(pattern: string, path: string): boolean {
  const want = pattern.split("/");
  const have = path.split("/");
  return want.length === have.length && want.every((part, i) => part === "*" || part === have[i]);
}

function find(routes: Routes, method: string, path: string): Handler | undefined {
  for (const [key, handler] of Object.entries(routes)) {
    const [first = "", second] = key.split(" ");
    const [keyMethod, pattern] = second === undefined ? ["GET", first] : [first, second];
    if (keyMethod === method && matches(pattern, path)) return handler;
  }
  return undefined;
}

function json(status: number, body: unknown, etag?: string): Response {
  return new Response(status === 304 || body === undefined ? null : JSON.stringify(body), {
    headers: {
      ...(etag === undefined ? {} : { ETag: etag }),
      "Content-Type": "application/json",
      Date: new Date(Date.now()).toUTCString(),
    },
    status,
  });
}

// why: the event stream stays open until the test drops it or the console aborts it.
function openStream(
  streams: ReadableStreamDefaultController<Uint8Array>[],
  signal: AbortSignal | null | undefined,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streams.push(controller);
      signal?.addEventListener("abort", () => {
        try {
          controller.close();
        } catch {
          // why: the test already ended this stream.
        }
      });
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" }, status: 200 });
}

function callOf(url: URL, init: Parameters<Fetch>[1]): Call {
  const bearer = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "");
  return {
    ...(bearer === undefined ? {} : { bearer }),
    body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    method: init.method ?? "GET",
    path: url.pathname,
    search: url.search,
    ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
  };
}

export function renderConsole(options: ConsoleOptions = {}) {
  vi.useFakeTimers({
    now: NOW,
    toFake: options.fakeTimers === true ? ["Date", ...TIMERS] : ["Date"],
  });
  const routes: Routes = {
    ...EMPTY,
    "/v1/identity":
      options.token === null
        ? { body: { error: { code: "UNAUTHENTICATED", message: "Sign in" } }, status: 401 }
        : { body: { name: "operator", role: options.role ?? "admin" } },
    "/v1/status": {
      body: { daemon: { mode: options.mode ?? "gateway", version: "0.6.0", ...options.daemon } },
    },
    ...options.routes,
  };
  const calls: Call[] = [];
  const unanswered: string[] = [];
  const encoder = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let streamsOpened = 0;

  const fetch: Fetch = async (input, init) => {
    const url = new URL(input, "http://console.test");
    if (url.pathname === STREAM) {
      streamsOpened += 1;
      return openStream(streams, init.signal);
    }
    const call = callOf(url, init);
    calls.push(call);
    const handler = find(routes, call.method, call.path);
    if (handler === undefined) {
      unanswered.push(`${call.method} ${call.path}`);
      return json(404, { error: { code: "NOT_FOUND", message: "No route in this test" } });
    }
    const answer = typeof handler === "function" ? await handler(call) : handler;
    const tag = new Headers(init.headers).get("If-None-Match");
    if (answer.etag !== undefined && tag === answer.etag) return json(304, undefined, answer.etag);
    if (answer.body instanceof Uint8Array)
      return new Response(new Uint8Array(answer.body), { status: answer.status ?? 200 });
    return json(answer.status ?? 200, answer.body, answer.etag);
  };

  const session = createSession(() => window.sessionStorage, {
    fetch,
    now: () => Date.now(),
    reload: options.reload ?? (() => undefined),
  });
  if (options.token !== null) session.signIn(options.token ?? "tok_operator");
  const api = createApiClient({ fetch, onRefused: session.refused, token: session.token });
  const preferences = createPreferences(() => window.localStorage);
  session.start();
  window.history.pushState(null, "", options.path ?? "/");
  const user = userEvent.setup(
    options.fakeTimers === true ? { advanceTimers: vi.advanceTimersByTime.bind(vi) } : {},
  );
  const view = render(<App api={api} fetch={fetch} preferences={preferences} session={session} />);

  return {
    ...view,
    calls,
    // why: a test that the console kept its live connection counts the streams it opened.
    streamsOpened: () => streamsOpened,
    callsTo: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
    // why: the stream the console follows, so a test says what the daemon announces.
    events: {
      push(name: string, envelope: unknown) {
        const frame = `event: ${name}\ndata: ${JSON.stringify(envelope)}\n\n`;
        for (const stream of streams) stream.enqueue(encoder.encode(frame));
      },
      // why: the daemon going away: the stream ends, and the console opens a new one once the daemon
      // answers `/v1/healthz` again.
      drop() {
        for (const stream of streams.splice(0)) stream.close();
      },
    },
    session,
    unanswered,
    user,
  };
}

// why: happy-dom sizes its window through this one call, and its type is not on `window`.
export function resizeWindow(width: number, height: number): void {
  const { happyDOM } = window as unknown as {
    happyDOM: { setViewport(size: { height: number; width: number }): void };
  };
  happyDOM.setViewport({ height, width });
}
