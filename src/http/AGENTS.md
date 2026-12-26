# HTTP frontend

Does: the network API — `/v1` routes, bearer token → session, SSE, lease-request resources, console files.
Surface: [http-api.mdx](../../website/src/content/docs/docs/using-devices/http-api.mdx), [console.mdx](../../website/src/content/docs/docs/reference/console.mdx).

## Rules

Dispatch:

- Never a second dispatcher and never the unix socket: `deps.dispatch` is the daemon's own dispatcher, called in process. Role check, `authorize` and readiness parking run there.
- No role or `authorize` check here. The exceptions: the cross-site check on a proxy-signed identity (`requireAuth`), the path gate for a handover identity (`requireAuth`), the lease lookup of a module's lease route and of the lease file routes, and request ownership (`requireOwnRequest`): a stored request is read or cancelled by its owner or an operator, else 403.
- `app.ts` is a pure request → response function; the console lives in `server.ts`.
- Never imports drivers or gateway. No lint rule holds this.
- The listener starts right after the socket claim, before startup convergence. Early requests park in the dispatcher.

Auth and answers:

- `requireAuth` runs on every route but `GET /v1/healthz`, mounts and module lease routes included. Who the caller is, is `src/auth`'s answer; a `worker` join token gets 403 on every route.
- A proxy-signed (`ambient`) identity on any method but GET, HEAD or OPTIONS needs `Sec-Fetch-Site: same-origin` exactly, else 403 `FORBIDDEN`. So does a WebSocket upgrade. Tokens are exempt.
- A subscription stream (a request's events, a lease's events, the event stream) opened by an identity with `expiresAt` ends then, and so does a screen stream. Exec and component-install streams take no deadline.
- `TokenConnections` is the one record of what a token holds open, a handover's under its owner's token. A new long-lived answer or socket must `track` itself; a module's body does through `identity.onRevoked`. Lease files and agent-device calls do not.
- No secret or hash in a body: `token.list`'s output schema has neither. The secret is shown once, by `token.create`.
- An error nothing recognizes answers `INTERNAL`, "Internal error", and is logged; its own message never leaves.
- The ETag step buffers a body to hash it, so it runs only on a JSON answer under `/v1` that is not a mount's. A stream's or a mount's body is never read.
- The `request` log line carries `code` on an answer `errorResponse` wrote, which records it on the context. The log step reads no body, so a mount's own answer and a worker's answer relayed by a gateway log their status alone.
- `emptyBodyAsNone` runs before the validator on a route whose body is optional: an empty body is read as none, whatever the content type.
- After an answer sent before its request body ended (any status or method), `server.ts` reads and drops the rest for up to `UNREAD_BODY_LINGER_MS`, then destroys the socket if more still comes. It holds off `destroySoon`, by which Node and the adapter would close sooner. No other bound: `requestTimeout` is off.

Route declarations:

- A route's error code lists are documentation: nothing enforces them.
- A handler's JSON reply is type-checked against its declaration, never at run time. A stream or a bodiless 204 returns any `Response`.
- `buildOpenApiDocument` writes the document from the same declarations, plus the routes of every module definition that carries `http`. `core-routes.test.ts` checks that every route the app serves is declared, and that its first path segment is in the contract's `CORE_ROUTE_SEGMENTS`, which a module's name may not start with.
- A module's lease route (`HttpLeaseRoute`) gets the lease already resolved through `findOwnedLease(deps, session, id, access)` where `access` is `"read"` (owner, viewer or operator) or `"hold"` (refuses `viewer` with 403 before calling `lease.get`): routes without `viewerLeaseRoute: true` pass `"hold"` (default-deny), while `viewerLeaseRoute: true` (`stream`) passes `"read"`; anyone else, and an unknown id, get 404 `UNKNOWN_LEASE`. The module never checks an owner, and http knows a module only by its name. Lease files and `GET /v1/leases/{id}/events` also pass `"hold"`.
- `GET /v1/session` is the daemon protocol over a WebSocket (ADR 0081): `app.session` runs `requireAuth`, then hands the connection and `buildHttpSession(identity)` to `deps.acceptSession`. A session or lease socket ends at its identity's `expiresAt`. A plain GET answers 426.
- A WebSocket upgrade of a lease route goes through `app.leaseSocket`, which runs the same auth and lease resolution, then the route's `socket.open`. A route with no `socket` answers 404 to an upgrade.

Lease requests:

- The record is the daemon's (`LeaseRequestReader`: a worker's request book or a gateway's coordinator), read through `leaseRequestRecordSchema`. `LeaseRequestTracker` stores none.
- `POST /v1/lease-requests` answers 201 once the daemon has stored the request and then reported progress or granted. It answers at once on admission for `allowDownload` (not on a gateway: `answerDownloadsEarly`) and for a replayed request. A rejection before that fails the `POST`.
- A request's event stream ends at a terminal stage, or at once when nothing in this process drives it.

Streams:

- The exec and component-install streams open on `onStarted`; a failure before that is a plain error response.
- A stream whose source sets `cutOffUnread` (the event stream, a lease's events, a lease request's) is cut off when its writes are stuck for 60 s or over 32 MB wait (ADR 0146 §5): its body errors, and `server.ts` destroys the socket, since a close would wait for the client. A test that jumps a `FakeClock` past that in one step starves its own reader.
- `OutputRelay`: the write promise is the backpressure. Once the client is gone the command runs on and nothing is kept (`OutputRelay.bufferedCount` is asserted).
- `LeaseNoticeBuffer` takes the lease's health facts from the daemon's `OwnerRoutedFacts`, pushes them live to SSE listeners and keeps them until the lease's renew drains them into `notices`. `lease_lost` clears the lease.

## Known gaps

- **The notice buffer is the last frontend-held state.** It is in memory and resets on a daemon restart, so a polling client loses the health facts it had not drained. It needs a durable record of why a lease ended first.
- **Single-lease reads answer 404, not 403, for an unowned lease.** `GET /v1/leases/{id}` and its `/events` dispatch `lease.get`, which answers `UNKNOWN_LEASE` for a lease that is not there and for one the caller does not own alike. Renew and release dispatch directly and answer 403.
- **Error codes outside the contract union.** `UNKNOWN_LEASE_REQUEST` and `REQUEST_NOT_CANCELLABLE` (`errors.ts`) have no `ERROR_TABLE` row, so a typed client sees `UNKNOWN_DAEMON_ERROR`.
