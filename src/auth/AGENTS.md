# Auth

Does: turns a credential into an identity. The token store, the per-start admin secret, the socket `hello` check, the uplink join-token check and the HTTP request check live here and nowhere else.

## Rules

Strategies (ADR 0033):

- `authenticateRequest` asks the enabled strategies in registry order (`strategies/index.ts`): `handover`, `token`, then `proxy`: a handover secret is a hash in `lease_handovers`, so it is `not-mine` to any other credential and a good `slk_` token wins. The first answer other than `not-mine` ends the list, and the refusal's message and details come from the strategy.
- `not-mine` means the strategy's credential is absent. It is not a refusal: the next strategy is asked.
- `strategies/conformance.test.ts` runs every registered strategy: `not-mine` without its credential, `via` equal to its name.

The handover strategy (ADR 0098):

- A hash in `lease_handovers` is its credential; any other `slk_` secret is `not-mine`, so the token strategy answers it.
- It reads the lease through the `LiveLeases` port, bound by the daemon after the registry loads (worker) or the lease index exists (gateway); until then every lease is `unknown`.
- `ended`, or `live` with another `grantedAt`, deletes the row and is refused as an unknown token; `unknown` refuses and keeps the row.
- The identity's `scope` carries the row's `grantedAt`; the dispatcher refuses every scoped call whose lease is not live with that `grantedAt` and the same owner (`refuseEndedScope`, `daemon/dispatch.ts`), so a session held open does not reach a later lease under the same id.
- An owner whose id starts `tok_` is checked: a missing or expired token refuses it, and the owner's `expiresAt` is the identity's. `tokens.revoke` deletes the owner's rows.

The proxy strategy:

- With `header: authorization`, only a `Bearer` value that does not start `slk_` is its credential.
- A credential over `HEADER_MAX_LENGTH` (`strategies/proxy-jwt/index.ts`) is `malformed`, and nothing is fetched for it.
- A verified JWT with no person claims is `not-mine`, not a refusal.
- A refusal is one `warn` log line with the reason and jose's message, never the JWT.
- A proxy identity is `ambient` and carries `expiresAt`: http's cross-site check and the stream deadlines read them.
- `KeyCache` is ours, not jose's remote set, so it runs on the `Clock`.
- It fails closed: a failed fetch keeps the keys while they are younger than `KEY_KEEP_MS` (`strategies/proxy-jwt/key-cache.ts`); past that they are dropped and every proxy JWT is `keys-unavailable` until a fetch works.
- An unknown key id refetches at most once per `UNKNOWN_KEY_REFETCH_MS`, counted from the last good fetch.
- The fetch goes through the `KeySetFetcher` port, which never follows a redirect and caps the body.

Tokens and the uplink:

- A token made with an expiry is refused as expired from `expiresAt` on (`isExpired`, `tokens.ts`), with its own 401 message; the row stays listed until revoked. An unexpired one's identity carries `expiresAt`. A worker join token never has one.
- A worker join token is `forbidden` on HTTP and accepted only by `authenticateUplink`.
- The claimed worker id is checked against the id alphabet before any pin, so `*`, `.`, `..` and an empty id never reach the store.
- A join token is pinned to the first worker id it is accepted with, and a worker id to one live token. Re-pairing is `token revoke` + `token create`.
- Every verify reads the `tokens` table, so a `token revoke` takes effect at once.
- `createAuth` takes the daemon's `SqliteDatabase`, never the state module.

Socket:

- At `hello`, no credential is `agent`. A credential that is neither an operator token nor the admin secret is `AdminAuthenticationFailedError`, never a quiet `agent`.
- The admin secret's hash lives in memory from construction; the plaintext is written to `admin.token` only by `persist`, which the daemon calls after the socket claim.

## Adding a strategy

1. A directory under `strategies/`, and one line in `strategies/index.ts`: its place in the list is its priority.
2. A fixture in `strategies/conformance.test.ts`.
3. If it owns a config key under `http`: the mirror in the contract's `configSchema`. `src/core/config.ts` validates and defaults the key from the definition.
