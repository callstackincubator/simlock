import type { Context, MiddlewareHandler, Next } from "hono";

import { type Auth, AuthError, type Identity } from "../auth/index.js";
import { HttpApiError } from "./errors.js";

export interface AuthEnv {
  readonly Variables: {
    identity: Identity;
  };
}

export function requireAuth(
  auth: Pick<Auth, "authenticateRequest">,
  options: { readonly signInUrl?: string | undefined } = {},
): MiddlewareHandler<AuthEnv> {
  return async (c: Context<AuthEnv>, next: Next) => {
    try {
      c.set("identity", await auth.authenticateRequest(c.req.raw.headers));
    } catch (error: unknown) {
      if (!(error instanceof AuthError)) throw error;
      const signInUrl = error.status === 401 ? options.signInUrl : undefined;
      let extra: Record<string, unknown> | undefined =
        error.details === undefined
          ? undefined
          : { details: error.details, ...reasonOf(error.details) };
      if (signInUrl !== undefined) extra = { ...extra, signInUrl };
      throw new HttpApiError(
        error.status,
        error.status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN",
        error.message,
        extra,
      );
    }
    refuseOutsideScope(c);
    refuseCrossSiteChange(c);
    await next();
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function refuseCrossSiteChange(c: Context<AuthEnv>): void {
  if (!c.get("identity").ambient) return;
  // why: a WebSocket upgrade is a GET a browser opens cross-site with the person's cookies, so it needs the header like a change.
  const upgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
  if (SAFE_METHODS.has(c.req.method) && !upgrade) return;
  if (c.req.header("sec-fetch-site") === "same-origin") return;
  throw new HttpApiError(
    403,
    "FORBIDDEN",
    "Cross-site request refused: a request signed in through a sign-in proxy must come from the console",
  );
}

function reasonOf(details: unknown): { reason?: string } {
  const reason = (details as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? { reason } : {};
}

// why: a handover identity reaches its lease's own paths and the shared ones; a route nobody listed stays refused, so a new route cannot reach the owner's other leases (ADR 0098 §2). `/v1/agent-device/*` passes, since the front holds every call to the lease itself.
const SHARED_PATHS = new Set(["/v1/leases", "/v1/identity", "/v1/healthz", "/v1/session"]);

function withinScope(path: string, leaseId: string): boolean {
  const segments = path.split("/");
  const plain = segments.every(
    (segment) => segment !== "." && segment !== ".." && !segment.includes("%"),
  );
  if (!plain || segments[1] !== "v1") return false;
  const ownLease = segments.length >= 4 && segments[2] === "leases" && segments[3] === leaseId;
  return SHARED_PATHS.has(path) || ownLease || segments[2] === "agent-device";
}

function refuseOutsideScope(c: Context<AuthEnv>): void {
  const scope = c.get("identity").scope;
  if (scope === undefined) return;
  if (withinScope(c.req.path, scope.leaseId)) return;
  throw new HttpApiError(
    403,
    "FORBIDDEN",
    `A handover credential reaches only lease ${scope.leaseId}`,
  );
}
