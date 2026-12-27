import { z } from "@hono/zod-openapi";

import {
  eventEnvelopeSchema,
  settingsPatchBodySchema,
  updateRequestedVersionSchema,
  WORKER_ID_MAX,
} from "../contract/index.js";
import { OPERATIONS } from "../contract/operations/index.js";
import { declareRoute, firstValue, platformQuerySchema, sseMessage } from "./routes.js";

const workerParamsSchema = z.object({ id: z.string() });

export const workerListRoute = declareRoute({
  method: "get",
  path: "/v1/workers",
  tag: "Workers",
  summary: "The workers the gateway holds; a worker lists itself",
  role: "viewer",
  reply: OPERATIONS["worker.list"].output,
});

export const inboxRoute = declareRoute({
  method: "get",
  path: "/v1/inbox",
  tag: "Workers",
  summary: "What needs the operator: the Inbox items",
  role: "viewer",
  notes:
    "The daemon decides: workers that are lost, incompatible, drained, failed to update or over their RAM budget; devices that are quarantined, stalled or absent; requests that have waited over 60 s; leases with under 5 minutes left. A gateway answers for its fleet, a worker for itself.",
  reply: OPERATIONS["inbox.get"].output,
});

export const configRoute = declareRoute({
  method: "get",
  path: "/v1/config",
  tag: "Workers",
  summary: "The daemon's live configuration, secrets masked",
  role: "viewer",
  notes:
    "Answers for the daemon that serves it: a gateway's own configuration, never its workers'. A secret is shown as [redacted]. Change a value with `simlock config set` on the daemon's machine, or `simlock --gateway config set` for a gateway.",
  reply: OPERATIONS["config.get"].output,
});

export const settingsRoute = declareRoute({
  method: "get",
  path: "/v1/settings",
  tag: "Workers",
  summary:
    "Every setting of the daemon: running, saved and default value, and how a change applies",
  role: "admin",
  notes:
    "A worker lists all its settings, a gateway its own. A secret row says only whether it is set. `consoleUrl` is where the console will be after a restart, `null` when HTTP is off. `fileProblem` says why config.json does not load (only the key, under a secret key), and then no row has a saved value.",
  reply: OPERATIONS["settings.get"].output,
});

// why: ADR 0099 §2: the body is the dotted keys `config set` takes, one or more in one write, and `null` removes a key so its default holds again.
export const settingsPatchRoute = declareRoute({
  method: "patch",
  path: "/v1/settings",
  tag: "Workers",
  summary: "Change one or more settings in config.json, written at once or not at all",
  role: "admin",
  notes:
    "The body maps dotted keys to values, 1 to 50 keys; a value replaces its key whole and `null` removes the key. Three keys apply at once (`idle.shutdownAfterMs`, `idle.deleteAfterMs`, `diskPressure.freeBytesThreshold`); every other waits for a restart. A key that names a program, and `update.verify`, is changed only over the daemon's local socket. The answer is `GET /v1/settings`'s, plus `removed`: retired keys the write dropped.",
  request: { json: settingsPatchBodySchema },
  reply: OPERATIONS["settings.set"].output,
});

export const workerDrainRoute = declareRoute({
  method: "post",
  path: "/v1/workers/{id}/drain",
  tag: "Workers",
  summary: "Stop sending new leases to a worker",
  role: "admin",
  notes:
    "Takes no body. Gateway only: a worker answers 501 UNSUPPORTED_IN_WORKER_MODE. Its existing leases stay.",
  request: { params: workerParamsSchema },
  reply: OPERATIONS["worker.drain"].output,
  errors: { 404: ["UNKNOWN_WORKER"], 501: ["UNSUPPORTED_IN_WORKER_MODE"] },
});

export const workerUndrainRoute = declareRoute({
  method: "delete",
  path: "/v1/workers/{id}/drain",
  tag: "Workers",
  summary: "Send new leases to a drained worker again",
  role: "admin",
  notes: "Gateway only: a worker answers 501 UNSUPPORTED_IN_WORKER_MODE.",
  request: { params: workerParamsSchema },
  reply: OPERATIONS["worker.undrain"].output,
  errors: { 404: ["UNKNOWN_WORKER"], 501: ["UNSUPPORTED_IN_WORKER_MODE"] },
});

export const workerRemoveRoute = declareRoute({
  method: "delete",
  path: "/v1/workers/{id}",
  tag: "Workers",
  summary: "Forget a disconnected worker",
  role: "admin",
  notes: "Gateway only: a worker answers 501 UNSUPPORTED_IN_WORKER_MODE.",
  request: { params: workerParamsSchema },
  reply: OPERATIONS["worker.remove"].output,
  errors: { 409: ["WORKER_CONNECTED"], 501: ["UNSUPPORTED_IN_WORKER_MODE"] },
});

const updateBodySchema = z
  .object({
    version: updateRequestedVersionSchema.optional(),
    force: z.boolean().optional(),
    allowDowngrade: z.boolean().optional(),
  })
  .strict();

export const updateRoute = declareRoute({
  method: "post",
  path: "/v1/update",
  tag: "System",
  summary: "Update this daemon to a Simlock version",
  role: "admin",
  notes:
    "The body is optional: without a version the newest release is installed. A version older than the running one is refused with 409 UPDATE_DOWNGRADE unless `allowDowngrade` is true. One that cannot read this daemon's `state.db` or `history.db` is refused with 409 UPDATE_DATABASE_NEWER, with or without it. One that Simlock's own release workflow did not build is refused with 409 UPDATE_NOT_VERIFIED, and one that could not be checked with 502 UPDATE_RESOLVE_FAILED, unless `update.verify` is false. The daemon takes no new leases while it waits for its leases to end, installs and restarts. 202 when this call began the update; 200 when it followed an update that was already running, or nothing needed updating (`upToDate`). On a gateway it updates the gateway itself, with no lease wait: a gateway holds none.",
  request: { optionalJson: updateBodySchema },
  reply: OPERATIONS["daemon.update"].output,
  status: 202,
  alsoStatus: 200,
  errors: {
    409: [
      "UPDATE_UNSUPPORTED_INSTALL",
      "UPDATE_SHARED_INSTALL",
      "UPDATE_DOWNGRADE",
      "UPDATE_DATABASE_NEWER",
      "UPDATE_NOT_VERIFIED",
    ],
    502: ["UPDATE_RESOLVE_FAILED"],
  },
});

export const updateStatusRoute = declareRoute({
  method: "get",
  path: "/v1/update/status",
  tag: "System",
  summary: "See what the automatic update and its rollout are doing",
  role: "admin",
  notes:
    "`autoUpdate` is the policy, the last update and skip, `paused` and `halted`. `rollout` is a gateway's: its release, its step and one entry per worker (`done`, `held`, `sent`, `next`, `skipped`, `drained` or `ahead`); it is `null` on a worker and with `update.auto` off.",
  reply: OPERATIONS["update.status"].output,
});

const UPDATE_CHANGE_ERRORS = { 400: ["BAD_REQUEST"] } as const;

export const updatePauseRoute = declareRoute({
  method: "post",
  path: "/v1/update/pause",
  tag: "System",
  summary: "Stop the automatic update from starting anything new",
  role: "admin",
  notes:
    "Takes no body. A gateway releases the workers it holds and sends none; a worker's tick starts nothing. It lasts across a restart. 400 BAD_REQUEST on a worker that joined a gateway and with `update.auto` off. The answer is `GET /v1/update/status`'s.",
  reply: OPERATIONS["update.pause"].output,
  errors: UPDATE_CHANGE_ERRORS,
});

export const updateResumeRoute = declareRoute({
  method: "post",
  path: "/v1/update/resume",
  tag: "System",
  summary: "Clear a halt, a pause and a failed release",
  role: "admin",
  notes:
    "Takes no body. Works with `update.auto` off. 400 BAD_REQUEST on a worker that joined a gateway. The answer is `GET /v1/update/status`'s.",
  reply: OPERATIONS["update.resume"].output,
  errors: UPDATE_CHANGE_ERRORS,
});

export const updateNowRoute = declareRoute({
  method: "post",
  path: "/v1/update/now",
  tag: "System",
  summary: "Let the automatic update start outside its window",
  role: "admin",
  notes:
    "Takes no body. It lasts until nothing more may start, or 24 hours. 400 BAD_REQUEST while the rollout is halted, on a worker that joined a gateway and with `update.auto` off. The answer is `GET /v1/update/status`'s.",
  reply: OPERATIONS["update.now"].output,
  errors: UPDATE_CHANGE_ERRORS,
});

export const restartRoute = declareRoute({
  method: "post",
  path: "/v1/restart",
  tag: "System",
  summary: "Restart this daemon",
  role: "admin",
  notes:
    "The daemon hands the restart to the updater, which stops it and starts it again with no install. Leases are kept. Answers once the updater is launched, not once the daemon is back; a second call while one restart runs answers 202 as well. Refused while an update runs, and while `config.json` does not load, because the daemon would stop and not come back.",
  reply: OPERATIONS["daemon.restart"].output,
  status: 202,
  errors: { 400: ["BAD_REQUEST"], 503: ["DAEMON_UPDATING"] },
});

export const workerUpdateRoute = declareRoute({
  method: "post",
  path: "/v1/workers/{id}/update",
  tag: "Workers",
  summary: "Update one worker to a Simlock version",
  role: "admin",
  notes:
    "The body is optional, as for `POST /v1/update`. An older version also needs `gateway.allowDowngrade` in the worker's own settings. The gateway asks the worker to update; the worker takes no new leases while it waits for its leases to end. 202 when this call began the update; 200 when it followed one that was running, or nothing needed updating (`upToDate`). A worker that shows `incompatible` can be updated too. The gateway's drain set is not touched. Gateway only: a worker answers 501 UNSUPPORTED_IN_WORKER_MODE.",
  request: { params: workerParamsSchema, optionalJson: updateBodySchema },
  reply: OPERATIONS["worker.update"].output,
  status: 202,
  alsoStatus: 200,
  errors: {
    404: ["UNKNOWN_WORKER"],
    409: [
      "WORKER_NOT_CONNECTED",
      "UPDATE_UNSUPPORTED_INSTALL",
      "UPDATE_SHARED_INSTALL",
      "UPDATE_DOWNGRADE",
      "UPDATE_DATABASE_NEWER",
      "UPDATE_NOT_VERIFIED",
    ],
    502: ["UPDATE_RESOLVE_FAILED"],
    501: ["UNSUPPORTED_IN_WORKER_MODE"],
  },
});

export const componentListRoute = declareRoute({
  method: "get",
  path: "/v1/components",
  tag: "Components",
  summary: "The simulator runtimes and system images on this machine",
  role: "any",
  notes: "Worker only: a gateway answers 501 UNSUPPORTED_IN_GATEWAY_MODE.",
  request: { query: platformQuerySchema },
  reply: OPERATIONS["component.list"].output,
  errors: { 501: ["UNSUPPORTED_IN_GATEWAY_MODE"] },
});

const componentRemoveQuerySchema = z
  .object({ dryRun: firstValue(z.string().openapi({ enum: ["true", "false"] })).optional() })
  .superRefine((query, context) => {
    if (query.dryRun !== undefined && query.dryRun !== "true" && query.dryRun !== "false") {
      context.addIssue({ code: "custom", message: "dryRun must be true or false", path: [] });
    }
  });

export const componentRemoveRoute = declareRoute({
  method: "delete",
  path: "/v1/components/{platform}/{version}",
  tag: "Components",
  summary: "Remove an installed runtime or system image",
  role: "admin",
  notes:
    "Worker only: a gateway answers 501 UNSUPPORTED_IN_GATEWAY_MODE. The path values are checked by the daemon.",
  request: {
    params: z.object({ platform: z.string(), version: z.string() }),
    query: componentRemoveQuerySchema,
  },
  reply: OPERATIONS["component.remove"].output,
  errors: { 501: ["UNSUPPORTED_IN_GATEWAY_MODE"] },
});

export const baselineListRoute = declareRoute({
  method: "get",
  path: "/v1/baselines",
  tag: "Baselines",
  summary: "The baselines on this machine: the newest version of each, with its stale reason",
  role: "any",
  notes: "On a gateway, every worker's baselines, each with its `workerId`.",
  reply: OPERATIONS["baseline.list"].output,
});

export const baselineSaveRoute = declareRoute({
  method: "post",
  path: "/v1/baselines",
  tag: "Baselines",
  summary: "Save a held simulator or emulator as a baseline, ending its lease",
  role: "admin",
  notes:
    "A lease on a physical device is refused with 400. The lease has ended when the answer is 500 BASELINE_SAVE_FAILED. On a gateway the worker that holds the lease saves it; 503 WORKER_UNREACHABLE when that worker has no live link.",
  request: { json: OPERATIONS["baseline.save"].input },
  reply: OPERATIONS["baseline.save"].output,
  errors: {
    404: ["UNKNOWN_LEASE"],
    500: ["BASELINE_SAVE_FAILED"],
    503: ["WORKER_UNREACHABLE"],
  },
});

export const baselineRemoveRoute = declareRoute({
  method: "delete",
  path: "/v1/baselines/{name}",
  tag: "Baselines",
  summary: "Remove a baseline and the idle devices made from it",
  role: "admin",
  notes:
    "The name is checked by the daemon; a baseline a lease uses is refused with 409. A gateway requires `workerId` (the worker that holds the baseline) and answers 400 without it; a worker refuses it with 400.",
  request: {
    params: z.object({ name: z.string() }),
    query: z.object({ workerId: firstValue(z.string().min(1).max(WORKER_ID_MAX)).optional() }),
  },
  reply: OPERATIONS["baseline.remove"].output,
  errors: {
    400: ["BAD_REQUEST"],
    404: ["UNKNOWN_BASELINE", "UNKNOWN_WORKER"],
    409: ["BASELINE_IN_USE", "DEVICE_BUSY", "WORKER_NOT_CONNECTED"],
  },
});

export const tokenListRoute = declareRoute({
  method: "get",
  path: "/v1/tokens",
  tag: "Tokens",
  summary: "The token records, never a secret or a hash",
  role: "viewer",
  reply: OPERATIONS["token.list"].output,
});

const eventsQuerySchema = z.object({
  before: firstValue(z.string()).optional(),
  limit: firstValue(z.string()).optional(),
  since: firstValue(z.string()).optional(),
  worker: firstValue(z.string()).optional(),
});

export const eventsRoute = declareRoute({
  method: "get",
  path: "/v1/events",
  tag: "Events",
  summary: "Replay stored events, newest page first",
  role: "viewer",
  notes:
    "`since` is a duration such as 5m; `before` and `limit` page back through the history and cannot be used with `since`. A `since` that reaches more than 16 MB of events gets `HISTORY_RANGE_TOO_LARGE`: read those in pages. `worker` keeps only the events of that worker (1 to 128 characters); a gateway never returns a `worker.rejected` for it, and a worker answers only its own id.",
  request: { query: eventsQuerySchema },
  reply: z.object({ events: OPERATIONS["events.replay"].output }),
  errors: { 422: ["HISTORY_NOT_KEPT", "HISTORY_RANGE_TOO_LARGE"], 503: ["HISTORY_UNAVAILABLE"] },
  errorExtras: { 422: { fields: { oldestTs: z.number().optional() } } },
});

export const eventsStreamRoute = declareRoute({
  method: "get",
  path: "/v1/events/stream",
  tag: "Events",
  summary: "Stream every event as it happens",
  role: "viewer",
  notes:
    "A stream of messages, one per event: `event` is the event's name and `data` its envelope, whose `payload` is an open object. Each event's payload is in the Events reference, /simlock/docs/reference/events. A stream whose client reads nothing for 60 seconds while events wait, or that has more than 32 MB waiting, is cut off without its end: open it again and read what was missed from `GET /v1/events`.",
  stream: z.object({ data: eventEnvelopeSchema, event: z.string() }),
});

const componentInstallBodySchema = z
  .object({
    platform: z.string(),
    version: z.string(),
    workers: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .strict();

const installProgressSchema = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("waiting"), workerId: z.string().optional() }),
  z.object({
    stage: z.literal("downloading"),
    fraction: z.number().optional(),
    workerId: z.string().optional(),
  }),
]);

const installMessageSchema = sseMessage({
  progress: installProgressSchema,
  result: z.union([
    OPERATIONS["component.install"].output,
    OPERATIONS["worker.install-component"].output,
  ]),
  error: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
});

export const componentInstallRoute = declareRoute({
  method: "post",
  path: "/v1/components/install",
  tag: "Components",
  summary: "Install a simulator runtime or system image",
  role: "admin",
  notes:
    "Answers a stream of messages: progress, then result or error; a refusal before the install starts is a plain JSON error. Without `workers` the daemon installs here: worker only, a gateway answers 501 UNSUPPORTED_IN_GATEWAY_MODE. With `workers` a gateway relays the install to those workers (or all): gateway only, a worker answers 501 UNSUPPORTED_IN_WORKER_MODE; progress then names each workerId and result is `{results}`.",
  request: { json: componentInstallBodySchema },
  stream: installMessageSchema,
  errors: {
    403: ["DOWNLOADS_DISABLED"],
    404: ["UNKNOWN_WORKER"],
    422: ["NO_DRIVER"],
    501: ["UNSUPPORTED_IN_GATEWAY_MODE", "UNSUPPORTED_IN_WORKER_MODE"],
    503: ["WORKER_UNREACHABLE"],
    502: ["DOWNLOAD_FAILED"],
    504: ["DOWNLOAD_TIMEOUT"],
  },
});

export const ADMIN_ROUTES = [
  updateRoute,
  updateStatusRoute,
  updatePauseRoute,
  updateResumeRoute,
  updateNowRoute,
  restartRoute,
  workerListRoute,
  inboxRoute,
  configRoute,
  settingsRoute,
  settingsPatchRoute,
  workerDrainRoute,
  workerUndrainRoute,
  workerUpdateRoute,
  workerRemoveRoute,
  componentListRoute,
  componentRemoveRoute,
  componentInstallRoute,
  baselineListRoute,
  baselineSaveRoute,
  baselineRemoveRoute,
  tokenListRoute,
  eventsRoute,
  eventsStreamRoute,
] as const;
