# Contract

Does: the one typed daemon contract — operations, schemas, roles, errors, pushes, protocol range.

## Rules

Families:

- Each family folder has an `index.ts`; the contract index does not re-export it. A file imports only the family it needs, through that index. A change to a family reruns only the tests that load it.
- A file of the contract imports a family through its index too, and a family file imports its siblings in the contract directly, never the contract index: only a family's tests do.

Shapes:

- Public types are `z.infer`red from these schemas, never written a second time.
- The daemon parses every handler result through the output schema; a core field the schema does not declare is stripped, never sent.
- `config.get` carries a driver's own keys under `ios` and `android`, and a module's under `capabilities`, as sent: a new one is no shape change.
- `lease.request` holds `except` (a slim iOS simulator lease keeping slim categories running, ADR 0066) to one object-level refinement with no path (`exceptRefusal`, `operations-lease-request.ts`), so every transport answers `BAD_REQUEST` with the message as written: 1 to 16 names matching `EXCEPT_NAME_PATTERN`, none twice, never with `physical`, a platform but iOS or `mode: full`. The worker's default mode and a baseline's mode are checked in leasing.
- `lease.request` holds `needs` (ADR 0105) to its own object-level refinement with no path (`needsRefusal`): 1 to 32 `SLIM_FEATURE_NAMES` (`slim-features/`), none twice.
- `lease.request`'s `runId` is held to `RUN_ID_PATTERN` by one object-level refinement with no path (`refuseBadRunId`), and the HTTP body by the same one: the same words on every transport. A gateway hands it on as sent; MCP's `lease_simulator` leaves it out.
- `lease.request`'s `label` (1 to 64 UTF-16 units, no `Cc` character, U+2028 or U+2029) is held the same way (`refuseBadLabel`), the HTTP body by the same one. A gateway hands it on as sent, and MCP's `lease_simulator` keeps it.
- `lease.request`'s `metadata` (ADR 0074 §3) is held to one object-level refinement too (`refuseBadMetadata`): the same words on every transport. A gateway hands it to its admission command alone; nothing else may read it.
- Wire input is a claim: every field a gateway parses from a worker is bounded here (`fit*`, `CONSOLE_URL_MAX_LENGTH`, `relay/relay.ts`).
- One OS grammar (`grammar/os-range.ts`), one duration parser (`grammar/duration.ts`), one usage window (`usageWindow`, `grammar/usage-window.ts`), one events page query (`eventsPageQuery`, `events-page/events-page.ts`). Nobody else parses.
- `grammar/` and `inbox/` import no zod at run time: the console enters them through their indexes, and the contract index, which carries zod, only for types.

Operations:

- A call runs in a dispatcher, not here: parse input → role check → `authorize` → park on readiness → recheck a scoped session's lease → handler → parse output.
- An `authorize` hook lets an id nothing knows pass, so the handler's own not-found answers.
- `effect` (`read` | `write`) sets the daemon log level only. Never on the wire.
- `operations/operations.test.ts` holds the role and effect matrices; an operation missing from either fails.

Three identities:

- **principal** — fixed at `hello` for the connection. HTTP: the signed-in identity's.
- **requester** — per request (`requesterId`, default the principal). The one-lease-per-requester key.
- **owner** — `ownerId` on the lease, set from the principal at grant.

Protocol version:

- `PROTOCOL_VERSION_RANGE` in `protocol/protocol.ts` holds it, and nothing else writes the number. `DAEMON_PROTOCOL_VERSION` (`src/daemon-protocol/`) is its `max`.
- Every change to a contract shape bumps it by one in the same PR. Move `min` too, unless a compatibility path stays side by side.
- A change to a call the gateway sends to workers keeps the last release's worker working (the `fleet-window` CI job runs one scenario against it), or carries `Fleet-window: broken (<reason>)` and closes the window in `protocol/last-release.ts`; the bump check accepts the trailer and the closed record only together.
- `.agents/scripts/protocol-bump-check.mjs` (push and CI) counts every file under `src/contract/` as a shape except tests, `index.ts` files and its `NOT_SHAPES` helpers, and reads the protocol at `PROTOCOL_PATHS`; a helper with no wire shape joins `NOT_SHAPES`.
- `daemon.stop` and `daemon.update` are accepted at any version, so the upgrade path exists. Their input and answer never change shape; `operations/operations.test.ts` pins `daemon.update`'s JSON schemas.

Errors and views:

- `UNKNOWN_DAEMON_ERROR` and `CANCELLED` are built client side only.
- `workerViewFields` is the one builder of a worker view: a gateway's `WorkerLink` and a worker answering about itself both call it.
- In a worker view, `update`, `lastUpdateFailure` and `latestVersion` are `null` when there is nothing to show, and absent until the first status read. A status without an update clears `update`.

## Adding an operation

1. Its family's `operations/operations-*.ts`: `defineOperation`, with `authorize` when it acts on one lease. Add it to `OPERATIONS` (`operations/operations.ts`).
2. `operations/operations.test.ts`: a row in the role matrix and the effect matrix.
3. `protocol/protocol.ts`: `PROTOCOL_VERSION_RANGE` + 1.
4. Handlers in a `src/daemon/dispatcher-*.ts` part and `src/gateway/dispatcher.ts`. A gateway-only operation answers `UNSUPPORTED_IN_WORKER_MODE` on a worker; the reverse, `UNSUPPORTED_IN_GATEWAY_MODE`.
5. Client: a method on `SimlockClient` or `SimlockAdminClient` (`src/simlock-client/client-api.ts`), types in `src/simlock-client/types.ts`, re-exported from `src/client/index.ts` or `src/admin/index.ts`.
6. Frontends as needed: CLI, HTTP, MCP only for an agent session's need.
7. A new error code: `ErrorDetailsMap` and `ERROR_TABLE` (`errors/errors.ts`).
8. Docs: the website pages that describe it, at least [errors.mdx](../../website/src/content/docs/docs/reference/errors.mdx) (documentation rule 9).
