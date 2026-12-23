# 0144. A new token expires unless asked not to, and a sign-in proxy gives a role only to people it names

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet. Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0033][33] §3 (the `role` row, and which `http.proxyAuth` keys go together) and its
  rejected alternative on mapping groups, reversed for `operator` and `viewer`; [0035][35] §3 (the fixed
  event list); [0093][93] §1 ("Without it a token never expires"), §2 (an expired token is only ever
  revoked) and its rejected alternative "A default lifetime"; [0110][110] §1 (one `token.list` answer for
  viewers and operators) and its Consequence that proxy sign-in stays `operator`; [0132][132] §1 and §2 (a
  migration only renames or removes), as the proposed ADR 0141 (PR #2814) does.
- **Leaves as they are:** ADR 0003, 0036, 0046, 0081, 0098 and 0140. Join tokens are for the proposed ADR
  0142 (PR #2815) §9; without it they stay as today.

## Context

**Goal: access ends, or is asked for, unless someone decided otherwise.**

Today a token without `--expires-in` never ends, everyone a sign-in proxy lets in is an `operator`, and
`token list` does not say whether a token is still used.

| Fact, read in the code | It matters because |
| --- | --- |
| The CLI and the Node client make tokens through one operation. HTTP and the console have no way to make one | The default has one place |
| The local agent-device token is made below that operation | The default does not reach it, which was the reason ADR 0093 gave against a default |
| A lease outlives its token. The holder can no longer renew or release it, so it runs to its TTL | A token that ends in the middle of a job costs that job |
| A holder learns of the end from a 401: `Token <id> expired at <time>`. A local `--token` gets no such words | Nobody hears of it before |
| The token's id is the requester and the lease owner | A replaced token cannot reach the old one's leases |

What the proxies put in their signed JWT, from their documentation:

| Proxy | Groups | A new JWT |
| --- | --- | --- |
| [Cloudflare Access][cf] | Only if set up, inside `custom`. Values are dropped once `custom` is over about 1 KB | After the application session, [24 hours](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) by default |
| [Google IAP][iap] | None from Google. `email`, and `access_levels` inside `google` | Within about 10 minutes |
| [Pomerium][pom] | `groups`: ids and names in one list | Every 5 minutes |
| [oauth2-proxy][o2p], plain OIDC | The provider's own token: [Entra ID][entra] sends ids, and none at all above 200; [Keycloak][kc] can nest roles in `resource_access` and writes groups as paths by default | When the provider renews it |

A list of 142 group ids fills the 8 KiB we accept; Entra's 200 do not fit.

## Decision

### Tokens

1. **A new `agent`, `viewer` or `operator` token lasts 90 days.** `--expires-in` takes another time, or
   `never`. The daemon applies the default, in `token.create`, so every client gets it. The CLI says the
   end in one `notice` line. The local agent-device token does not expire.
2. **Existing tokens do not change.** One without an expiry never gets one by itself.
3. **`simlock token renew <id> [--expires-in]` moves the end of a token**, by default to 90 days from now.
   The id and the secret stay, and with them the holder's setup, leases and limit. It also works after the token expired, until it is revoked, and it can give an old
   token its first expiry. Only an operator may, and it emits `token.renewed`. A connection already open
   still ends at the old time and has to be opened again.
4. **A secret that must change is replaced**: make a new token, give it to the holder, wait until the old
   one is no longer used (decision 6), revoke it. Both work meanwhile, so jobs that read their token at
   the start see no gap. A holder that keeps a lease across the change ends it with the old token first.
5. **The end is announced for 14 days**, for a token made or renewed for 30 days or more:

   | Who | How |
   | --- | --- |
   | Holder, HTTP | A `Simlock-Token-Expires` header on each answer |
   | Holder, CLI and `@simlock/e2e` | One line a run, on stderr or in the job's log |
   | Holder, console | A line in the sidebar |
   | Operator | `token list`; a `doctor` warning, which stays for 14 days after the end; the event `token.expiring`, 14 days and 1 day before, once each across restarts |

   `identity.get` gains `expiresAt`, so `simlock whoami` shows it at any time. The 401 keeps its words and
   adds: ask an operator to run `simlock token renew <id>`. So does a local `--token`.
6. **`token list` shows operators `lastUsedAt`.** A use is an accepted request or sign-in; a token with an
   open connection is in use now; a handed-over lease does not count. The time is exact in memory and goes
   to `state.db` at most once an hour per token, and at a stop, so a crash can lose an hour. A failed
   write never refuses a request. It lives and goes with the token's row. Viewers do not see it, since a
   label often names a person.
7. **No address is kept.** The documented setup has an HTTPS proxy in front, so the socket's address is
   the proxy's. A list of trusted proxies would fix that, and a mistake in it lets a caller choose what is
   recorded. The proxy's own log has the address.
8. **A literal `--token` keeps working, with one `notice` line** naming the other ways. It is not refused
   later: `--token "$SECRET"` in a CI job looks the same to us, and on a machine with one user the flag
   shows the token to nobody new. A token file others can read already gets such a line.
9. **`token.created`, `token.renewed`, `token.revoked` and `token.expiring` may go to a webhook**, if a
   destination lists them. `lease.handover-created` may not: there can be one for each lease. It stays in
   `simlock events`. A standalone worker has no webhooks.

### People from a sign-in proxy

10. **`http.proxyAuth.roles` says who gets which role:**

    ```json
    { "claim": ["custom", "groups"], "operator": ["simlock-admins"], "viewer": ["eng"], "default": "none" }
    ```

    - `claim` is a name, or a list of names for a nested claim; a dot is part of a name. `"email"` works
      where a proxy sends no groups.
    - The claim is a string, read as one value, or a list of strings. Values match exactly.
    - The highest match wins: `operator`, `viewer`, `default`. An unknown key in `roles` is an error.
    - A missing claim or another shape is no match. Some of the above leave groups out when there are too
      many, so the docs say to send only the groups Simlock needs, or roles.
    - `default` is `none` unless set to `viewer`. `operator` is accepted only without lists: it is how to
      write today's behaviour.
    - `agent` cannot be given. It is shell access to a worker for a program, the console does not work
      with it, and ADR 0033's reason stands.
11. **No role is a 403**, and the console says who is signed in and that they have no role here, above
    the token form. The log has the claim's name and whether it was there, not its values. A Simlock
    token still wins over the proxy, so agents, CI and workers behind the proxy are not affected.
12. **A role lasts as long as the JWT that carries it.** Each request is judged by its own JWT, and a
    stream ends when its JWT does. A change of groups counts from the next JWT: for a quick change,
    shorten the proxy's session or end it there.
13. **An existing proxy setup keeps signing in operators; a new one must name `roles`.** A daemon that has
    `http.proxyAuth` without `roles` at its first start on this release gets `{"default":"operator"}` as a
    *pinned default* (ADR 0141 §7, or a copy of it if 0141 is not accepted). `doctor` goes on warning. No
    later release ends it. Anywhere else, a missing `roles` gives nobody a role, `config set` refuses it,
    and `doctor` says so.
14. **The way back in is the daemon's own machine.** The local CLI does not pass the proxy: set
    `http.proxyAuth` again and restart. An operator token works too, also through the proxy.

### What it does not protect

- **A token before its end.** Expiry limits how long; `token revoke` ends it now.
- **Tokens that exist today, or are made with `never`**, and **a token renewed by habit**: `lastUsedAt`
  helps an operator decide, and decides nothing.
- **An older release**, which ignores `roles`: after going back, the proxy's own policy must hold again.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Holders of existing tokens | They work as before, unless an operator renews one with an end. Operators see when one was last used | Yes |
| CI with a token made after the update | It ends after 90 days, with the warnings above. After that jobs fail with a 401 until an operator renews it; the secret in CI stays | No: renew, or `--expires-in never` |
| Scripts that make tokens | An end they did not ask for, a new field and a `notice` | No: pass `--expires-in` |
| Scripts with a literal `--token` | One more stderr line per command. One that takes any stderr output as failure breaks | No: use a file or the variable |
| Operators | A last use, warnings, one more command. Tokens they make end | Last use starts empty and fills at the next use |
| Viewers, by token or proxy | Token expiry as above; no last use | |
| People behind an existing proxy | Nothing until `roles` is set. Then some become viewers or get a 403 | Yes, the pinned default |
| Who sets up a proxy after the update | `roles` is required | No |
| Agents and people on the daemon's machine, with no token | Nothing | |

## Order of work

First 3, 5 to 8 and 9: they help alone. Then 1, once a release has carried the warnings. Decisions 10 to
14 need none of that; they could be an ADR of their own.

## Consequences

The protocol version moves. Measured with Node 24 on a Mac: a last-use write takes 0.01 ms and 4 KB of
log. Fifty busy tokens write 5 MB a day once an hour, and 300 MB once a minute. **Not proven:** a real
proxy's groups end to end. The rule in 10 was tried on claims shaped like the ones above; the Docker lane
with oauth2-proxy and Dex is where to prove it.

## Alternatives

- **30 days for operators.** The setup guides and `doctor` already say 90; one number is easier.
- **Refuse `token create` without `--expires-in`.** Nobody is surprised later, but every script that makes
  tokens breaks at once.
- **`token rotate`: a new secret under the same id.** Leases would stay reachable, but two secrets for one
  id need their own expiry, use and revoke. Jobs do not need it (decision 4). It can be added if
  long-lived holders do.
- **Ask the proxy or provider for groups.** A network call, and code for each product.
- **Make the proxy's `default` `none` for everyone later.** Whoever missed the news is locked out, and
  `doctor` already warns.

[33]: 0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md
[35]: 0035-a-gateway-sends-chosen-fleet-events-to-webhook-destinations.md
[93]: 0093-an-agent-or-operator-token-may-carry-an-expiry.md
[110]: 0110-a-viewer-role-reads-the-fleet-without-changing-it.md
[132]: 0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md
[cf]: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
[iap]: https://docs.cloud.google.com/iap/docs/signed-headers-howto
[pom]: https://www.pomerium.com/docs/reference/jwt-claim-headers
[o2p]: https://oauth2-proxy.github.io/oauth2-proxy/configuration/overview
[entra]: https://learn.microsoft.com/en-us/security/zero-trust/develop/configure-tokens-group-claims-app-roles
[kc]: https://www.keycloak.org/admin-api/protocol-mappers
