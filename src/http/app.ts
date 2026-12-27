import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { etag } from "hono/etag";

import type { LeaseSocket, LeaseSocketAccept, SessionOutcome } from "../ports/link/index.js";

import type { Identity } from "../auth/index.js";
import { eventsPageQuery } from "../contract/events-page/index.js";
import { checkDowngrade, usageWindow } from "../contract/grammar/index.js";
import { OPERATIONS } from "../contract/operations/index.js";
import { registerLeaseRequestRoutes } from "./app-lease-request-routes.js";
import { registerLeaseRoutes } from "./app-lease-routes.js";
import {
  emptyBodyAsNone,
  findOwnedLease,
  optionalQuery,
  parseDuration,
  statsRefusal,
  upgradeRequired,
} from "./app-helpers.js";
import type {
  Env,
  HttpAppDisposable,
  HttpCaller,
  HttpGatewayDeps,
  HttpLeaseSocketOutcome,
  LeaseSocketCapture,
} from "./app-types.js";
import { requireAuth } from "./auth.js";
import {
  baselineListRoute,
  baselineRemoveRoute,
  baselineSaveRoute,
  componentListRoute,
  componentRemoveRoute,
  configRoute,
  settingsPatchRoute,
  settingsRoute,
  eventsRoute,
  eventsStreamRoute,
  inboxRoute,
  tokenListRoute,
  restartRoute,
  updateRoute,
  updateNowRoute,
  updatePauseRoute,
  updateResumeRoute,
  updateStatusRoute,
  workerDrainRoute,
  workerListRoute,
  workerRemoveRoute,
  workerUndrainRoute,
  workerUpdateRoute,
} from "./admin-declarations.js";
import { DispatchError } from "../dispatch/index.js";
import { buildHttpSession } from "./dispatcher-session.js";
import { badRequest, errorResponse, mapError } from "./errors.js";
import {
  leaseFileDeleteRoute,
  leaseFileGetRoute,
  leaseFileListRoute,
  leaseFilePutRoute,
  leaseFolderGetRoute,
  leaseFolderPutRoute,
  leaseFilePushRoute,
  leaseFilePullRoute,
} from "./lease-declarations.js";
import { LeaseNoticeBuffer } from "./notices.js";
import {
  attachedPhonesRoute,
  catalogRoute,
  deviceAddRoute,
  deviceRemoveRoute,
  deviceTagRoute,
  devicesReplySchema,
  devicesRoute,
  healthzRoute,
  identityRoute,
  statsRoute,
  sessionRoute,
  statusRoute,
} from "./route-declarations.js";
import { validationHook } from "./routes.js";
import { pipeSse } from "./sse.js";
import { TOKEN_REVOKED_CLOSE, type TokenConnections } from "./token-connections.js";
import { LeaseRequestTracker } from "./tracker.js";
import { errorMessage } from "../shared/error-message/index.js";

export type { HttpAppDisposable, HttpGatewayDeps, HttpLeaseFiles, HttpMount } from "./app-types.js";

// why: an answer under `/v1` is data for a client, never a page, and these tell a browser so.
const API_BROWSER_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
} as const;

// fallow-ignore-next-line complexity -- route wiring for one focused resource surface; splitting it would scatter the shared closures (tracker, notices) across files for no clarity gain.
export function createHttpApp(deps: HttpGatewayDeps): OpenAPIHono<Env> & HttpAppDisposable {
  const app = new OpenAPIHono<Env>({ defaultHook: validationHook });
  const logger = deps.logger.child("http");
  const tracker = new LeaseRequestTracker({
    clock: deps.clock,
    dispatch: deps.dispatch,
    requests: deps.leaseRequests,
    answerDownloadsEarly: deps.answerDownloadsEarly,
  });
  const notices = new LeaseNoticeBuffer(deps.ownerRoutedFacts);

  const callerOf = (identity: Identity): HttpCaller => ({
    ...identity,
    onRevoked: (end) => deps.tokenConnections.track(identity, end),
  });

  const agentAuth = requireAuth(deps.auth);
  const identityAuth = requireAuth(deps.auth, { signInUrl: deps.auth.signInUrl });

  // why: The one error boundary. Hono's `compose` catches a thrown error at the layer that threw
  // it and hands it to `app.onError` right there -- it never propagates up through an outer
  // middleware's own `await next()` -- so this has to be `onError`, not a try/catch here.
  app.onError((error, c) => {
    const mapped = mapError(error, deps.classifyError);
    if (mapped.code === "INTERNAL") {
      logger.error("Unhandled request error", { message: errorMessage(error), path: c.req.path });
    }
    return errorResponse(c, error);
  });

  // why: `errorResponse` is called from routes and helpers that hold no deps, so the app's classifier travels on the request context.
  app.use("*", async (c, next) => {
    c.set("classifyError", deps.classifyError);
    await next();
  });

  // why: outside the ETag step, whose 304 keeps only a few headers, and outside `onError`, so every answer of the app passes here, a mount's and a relayed one too; a value the answer set itself stays.
  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(API_BROWSER_HEADERS)) {
      if (!c.res.headers.has(name)) c.header(name, value);
    }
  });

  app.use("*", async (c, next) => {
    const start = deps.clock.now();
    await next();
    // why: The one unauthenticated route is also the one a tunnel/load-balancer polls: logging it
    // would let an anonymous flood drive the synchronous log sink from the event loop.
    if (c.req.path === "/v1/healthz") return;
    const identity = c.get("identity") as Identity | undefined;
    const code = c.get("errorCode");
    logger.info("request", {
      ...(code === undefined ? {} : { code }),
      durationMs: deps.clock.now() - start,
      method: c.req.method,
      path: c.req.path,
      requesterId: identity?.principal,
      status: c.res.status,
    });
  });

  // why: Hono's `etag()` buffers the body to hash it, so it runs only under /v1 (a `*` step, so no `/v1/*` route is registered) on a JSON answer that is not a mount's, which it also gives `Cache-Control: no-store` unless it has one, so a CDN never stores it (a mount keeps the Cache-Control it set); a stream or a mount's own body is never read.
  const mountPrefixes = (deps.mounts ?? []).map((mount) => `/v1/${mount.prefix}`);
  const etagStep = etag();
  app.use("*", async (c, next) => {
    await next();
    const path = c.req.path;
    if (!path.startsWith("/v1/")) return;
    const mounted = mountPrefixes.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    );
    if (mounted || !c.res.headers.get("content-type")?.startsWith("application/json")) return;
    if (!c.res.headers.has("cache-control")) c.res.headers.set("Cache-Control", "no-store");
    await etagStep(c, () => Promise.resolve());
  });

  // why: Hono hands `onError` only an `Error` and rethrows any other thrown value past every step, so this innermost global step wraps one, and `onError` then answers it like any other.
  app.use("*", async (_c, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error(errorMessage(error), { cause: error });
    }
  });

  app.openapi(healthzRoute, (c) => c.json({ ok: true as const }, 200));

  app.openapi({ ...sessionRoute, middleware: [agentAuth] }, (c) => {
    const capture = (c.env as { leaseSocket?: LeaseSocketCapture } | undefined)?.leaseSocket;
    if (capture === undefined) return upgradeRequired() as never;
    const identity = c.get("identity");
    const { acceptSession } = deps;
    if (acceptSession === undefined) return c.notFound() as never;
    const session = buildHttpSession(identity);
    capture.session = {
      accept: (connection) => {
        acceptSession(connection, session);
        const { code, reason } = TOKEN_REVOKED_CLOSE;
        const close = () => connection.closeWith(code, reason);
        connection.onClose(deps.tokenConnections.track(identity, close));
      },
      ...(identity.expiresAt === undefined ? {} : { expiresAt: identity.expiresAt }),
    };
    return new Response(null, { status: 204 }) as never;
  });

  app.openapi({ ...statusRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("status.get", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...catalogRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "catalog.get",
        OPERATIONS["catalog.get"].input.parse(c.req.valid("query")),
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...componentListRoute, middleware: [agentAuth] }, async (c) => {
    const { platform } = c.req.valid("query");
    return c.json(
      await deps.dispatch(
        "component.list",
        platform === undefined ? {} : { platform },
        buildHttpSession(c.get("identity")),
      ),
      200,
    );
  });

  app.openapi({ ...componentRemoveRoute, middleware: [agentAuth] }, async (c) => {
    const { dryRun } = c.req.valid("query");
    const { platform, version } = c.req.valid("param");
    return c.json(
      await deps.dispatch(
        "component.remove",
        { platform, version, ...(dryRun === undefined ? {} : { dryRun: dryRun === "true" }) },
        buildHttpSession(c.get("identity")),
      ),
      200,
    );
  });

  app.openapi({ ...baselineListRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("baseline.list", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...baselineSaveRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "baseline.save",
        c.req.valid("json"),
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...baselineRemoveRoute, middleware: [agentAuth] }, async (c) => {
    const { workerId } = c.req.valid("query");
    return c.json(
      await deps.dispatch(
        "baseline.remove",
        { name: c.req.valid("param").name, ...(workerId === undefined ? {} : { workerId }) },
        buildHttpSession(c.get("identity")),
      ),
      200,
    );
  });

  app.openapi({ ...attachedPhonesRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("device.attached", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...deviceAddRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch("device.add", c.req.valid("json"), buildHttpSession(c.get("identity"))),
      200,
    ),
  );

  app.openapi({ ...deviceTagRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "device.tag",
        { id: c.req.valid("param").id, tags: c.req.valid("json").tags },
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...deviceRemoveRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "device.remove",
        { id: c.req.valid("param").id },
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  registerLeaseRequestRoutes(app, { agentAuth, deps, notices, tracker });

  registerLeaseRoutes(app, { agentAuth, deps, notices, tracker });

  app.openapi({ ...tokenListRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("token.list", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...identityRoute, middleware: [identityAuth] }, async (c) =>
    c.json(await deps.dispatch("identity.get", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...devicesRoute, middleware: [agentAuth] }, async (c) => {
    const devices = await deps.dispatch(
      "list.get",
      { kind: "devices" },
      buildHttpSession(c.get("identity")),
    );
    return c.json(devicesReplySchema.parse({ devices }), 200);
  });

  app.openapi({ ...workerListRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("worker.list", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...inboxRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("inbox.get", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...configRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("config.get", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...settingsRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("settings.get", {}, buildHttpSession(c.get("identity"))), 200),
  );

  app.openapi({ ...settingsPatchRoute, middleware: [agentAuth] }, async (c) => {
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const [key, value] of Object.entries(c.req.valid("json"))) {
      if (value === null) unset.push(key);
      else set[key] = value;
    }
    return c.json(
      await deps.dispatch("settings.set", { set, unset }, buildHttpSession(c.get("identity"))),
      200,
    );
  });

  app.openapi({ ...updateRoute, middleware: [agentAuth, emptyBodyAsNone] }, async (c) => {
    const { allowDowngrade, ...request } = c.req.valid("json");
    const session = buildHttpSession(c.get("identity"));
    const checked = await checkDowngrade(
      request,
      allowDowngrade,
      () => deps.dispatch("daemon.update", { query: true }, session),
      'To go back, add "allowDowngrade": true.',
    );
    if ("refusal" in checked) throw new DispatchError("UPDATE_DOWNGRADE", checked.refusal);
    const update = await deps.dispatch("daemon.update", checked.request, session);
    return c.json(update, update.started ? 202 : 200);
  });

  app.openapi({ ...updateStatusRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("update.status", {}, buildHttpSession(c.get("identity"))), 200),
  );

  for (const [route, operation] of [
    [updatePauseRoute, "update.pause"],
    [updateResumeRoute, "update.resume"],
    [updateNowRoute, "update.now"],
  ] as const) {
    app.openapi({ ...route, middleware: [agentAuth] }, async (c) =>
      c.json(await deps.dispatch(operation, {}, buildHttpSession(c.get("identity"))), 200),
    );
  }

  app.openapi({ ...restartRoute, middleware: [agentAuth] }, async (c) =>
    c.json(await deps.dispatch("daemon.restart", {}, buildHttpSession(c.get("identity"))), 202),
  );

  app.openapi({ ...workerUpdateRoute, middleware: [agentAuth, emptyBodyAsNone] }, async (c) => {
    const update = await deps.dispatch(
      "worker.update",
      { ...c.req.valid("json"), workerId: c.req.valid("param").id },
      buildHttpSession(c.get("identity")),
    );
    return c.json(update, update.started ? 202 : 200);
  });

  app.openapi({ ...workerDrainRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "worker.drain",
        { workerId: c.req.valid("param").id },
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...workerUndrainRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "worker.undrain",
        { workerId: c.req.valid("param").id },
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...workerRemoveRoute, middleware: [agentAuth] }, async (c) =>
    c.json(
      await deps.dispatch(
        "worker.remove",
        { workerId: c.req.valid("param").id },
        buildHttpSession(c.get("identity")),
      ),
      200,
    ),
  );

  app.openapi({ ...eventsRoute, middleware: [agentAuth] }, async (c) => {
    const { before, limit, since, worker } = c.req.valid("query");
    const answer = eventsPageQuery({ before, limit, since, worker });
    if ("refused" in answer) throw badRequest(answer.refused);
    const sinceTs = since === undefined ? undefined : deps.clock.now() - parseDuration(since);
    const events = await deps.dispatch(
      "events.replay",
      sinceTs === undefined ? answer.page : { ...answer.page, sinceTs },
      buildHttpSession(c.get("identity")),
    );
    return c.json({ events }, 200);
  });

  app.openapi({ ...statsRoute, middleware: [agentAuth] }, async (c) => {
    const query = c.req.valid("query");
    const asked = usageWindow(
      {
        ...optionalQuery(query.from, "from"),
        ...optionalQuery(query.since, "since"),
        ...optionalQuery(query.to, "to"),
      },
      deps.clock.now(),
    );
    if ("refused" in asked) throw badRequest(statsRefusal(asked.refused));
    return c.json(
      await deps.dispatch(
        "usage.get",
        query.ledger === undefined ? asked.window : { ...asked.window, includeLedger: true },
        buildHttpSession(c.get("identity")),
      ),
      200,
    );
  });

  app.openapi({ ...eventsStreamRoute, middleware: [agentAuth] }, async (c) => {
    const identity = c.get("identity");
    let unsubscribeBus: (() => void) | undefined;
    const session = buildHttpSession(identity, {
      manageEventSubscription: (subscribe) => {
        if (!subscribe) {
          unsubscribeBus?.();
          unsubscribeBus = undefined;
          return undefined;
        }
        return "http-sse";
      },
    });
    // why: Role check + startup-readiness parking, same as every other dispatched operation; the
    // actual live feed is wired below via `subscribe()`'s own return, since HTTP has no
    // persistent connection for the dispatcher's push mechanism to write through (ADR §8: "the
    // HTTP notice buffer stays, because a polling client has no connection to push to" --
    // this route is the same story for the full event bus).
    await deps.dispatch("events.subscribe", {}, session);
    return pipeSse(
      c,
      deps,
      {
        cutOffUnread: true,
        subscribe(send) {
          unsubscribeBus = deps.eventBus.subscribeAll((envelope) => {
            send({ data: envelope, event: envelope.event });
          });
          return () => {
            unsubscribeBus?.();
            unsubscribeBus = undefined;
          };
        },
      },
      identity.expiresAt,
    );
  });

  // why: the lease is resolved with `findOwnedLease(..., "hold")` (owner or operator; refuses viewer with 403) before the files handler runs, so it never checks an owner.
  const serveLeaseFiles = async (
    c: Context<Env>,
    id: string,
    name: string | undefined,
    action: "file" | "folder" | "push" | "pull" = "file",
  ) => {
    const identity = c.get("identity");
    const lease = await findOwnedLease(deps, buildHttpSession(identity), id, "hold");
    return deps.leaseFiles.handle(
      c.req.raw,
      identity,
      {
        deviceId: lease.deviceId,
        id: lease.id,
        ...(lease.workerId === undefined ? {} : { workerId: lease.workerId }),
        ...(lease.workerLeaseId === undefined ? {} : { workerLeaseId: lease.workerLeaseId }),
      },
      name,
      action,
    );
  };
  app.openapi({ ...leaseFolderPutRoute, middleware: [agentAuth] }, (c) => {
    const { id, name } = c.req.valid("param");
    return serveLeaseFiles(c as unknown as Context<Env>, id, name, "folder") as never;
  });
  app.openapi({ ...leaseFilePushRoute, middleware: [agentAuth] }, (c) => {
    const { id, name } = c.req.valid("param");
    return serveLeaseFiles(c as unknown as Context<Env>, id, name, "push") as never;
  });
  app.openapi({ ...leaseFilePullRoute, middleware: [agentAuth] }, (c) => {
    const { id, name } = c.req.valid("param");
    return serveLeaseFiles(c as unknown as Context<Env>, id, name, "pull") as never;
  });
  app.openapi({ ...leaseFolderGetRoute, middleware: [agentAuth] }, (c) => {
    const { id, name } = c.req.valid("param");
    return serveLeaseFiles(c as unknown as Context<Env>, id, name, "folder") as never;
  });
  for (const route of [leaseFilePutRoute, leaseFileGetRoute, leaseFileDeleteRoute]) {
    app.openapi({ ...route, middleware: [agentAuth] }, (c) => {
      const { id, name } = c.req.valid("param");
      return serveLeaseFiles(c as unknown as Context<Env>, id, name) as never;
    });
  }
  app.openapi(
    { ...leaseFileListRoute, middleware: [agentAuth] },
    (c) =>
      serveLeaseFiles(c as unknown as Context<Env>, c.req.valid("param").id, undefined) as never,
  );

  for (const mount of deps.mounts ?? []) {
    const handler = (c: Context<Env>) => mount.handle(c.req.raw, callerOf(c.get("identity")));
    app.all(`/v1/${mount.prefix}`, agentAuth, handler);
    app.all(`/v1/${mount.prefix}/*`, agentAuth, handler);
  }

  for (const route of deps.leaseRoutes ?? []) {
    app.all(`/v1/leases/:id/${route.name}`, agentAuth, async (c) => {
      const identity = c.get("identity");
      const lease = await findOwnedLease(
        deps,
        buildHttpSession(identity),
        c.req.param("id"),
        route.viewerLeaseRoute === true ? "read" : "hold",
      );
      const resolved = {
        deviceId: lease.deviceId,
        id: lease.id,
        ...(lease.workerId === undefined ? {} : { workerId: lease.workerId }),
        ...(lease.workerLeaseId === undefined ? {} : { workerLeaseId: lease.workerLeaseId }),
      };
      const capture = (c.env as { leaseSocket?: LeaseSocketCapture } | undefined)?.leaseSocket;
      if (capture === undefined) return route.handle(c.req.raw, callerOf(identity), resolved);
      if (route.socket === undefined) return c.notFound();
      const opened = await route.socket.open(c.req.raw, identity, resolved);
      if (typeof opened !== "function") return opened;
      capture.lease = {
        accept: closingOnRevoke(opened, identity, deps.tokenConnections),
        ...(identity.expiresAt === undefined ? {} : { expiresAt: identity.expiresAt }),
      };
      return new Response(null, { status: 204 });
    });
  }

  // why: `notices` holds a subscription for the app's lifetime -- exposed here rather than left to
  // leak, so a caller composing this app into a longer-lived process (the daemon) can
  // unsubscribe it on shutdown.
  return Object.assign(app, {
    dispose: () => {
      notices.dispose();
    },
    session: async (request: Request): Promise<SessionOutcome> => {
      const capture: LeaseSocketCapture = {};
      const response = await app.fetch(request, { leaseSocket: capture });
      return capture.session === undefined ? { response } : capture.session;
    },
    leaseSocket: async (request: Request): Promise<HttpLeaseSocketOutcome> => {
      const capture: LeaseSocketCapture = {};
      const response = await app.fetch(request, { leaseSocket: capture });
      return capture.lease ?? { response };
    },
  });
}

function closingOnRevoke(
  accept: LeaseSocketAccept,
  identity: Identity,
  tokenConnections: TokenConnections,
): LeaseSocketAccept {
  return Object.assign(
    (socket: LeaseSocket) => {
      let closed = false;
      let untrack: (() => void) | undefined;
      socket.onClose(() => {
        closed = true;
        untrack?.();
      });
      // why: the module takes the socket first, so a close here reaches it and it lets go of the device or the relay.
      accept(socket);
      if (closed) return;
      const { code, reason } = TOKEN_REVOKED_CLOSE;
      untrack = tokenConnections.track(identity, () => socket.close(code, reason));
    },
    accept.abandon === undefined ? {} : { abandon: accept.abandon },
  );
}
