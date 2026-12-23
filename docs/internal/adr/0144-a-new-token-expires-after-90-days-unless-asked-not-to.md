# 0144. A new token expires after 90 days unless asked not to

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Accepted:** by the maintainer on 2026-12-23
- **Issue:** [#2842](https://github.com/callstackincubator/simlock/issues/2842).
  Messages, limits and test cases belong to the feature.
- **Narrows:** [ADR 0033][33] §4 (what `identity.get` answers) and §6 (a stream ends at the expiry it
  was opened with); [0035][35] §3 (the fixed event list); [0081][81] §2 (a session does too);
  [0093][93] §1 ("Without it a token never expires"), §2 (an expired token stays refused) and its
  rejected alternative "A default lifetime"; [0098][98] §3 (a handover credential ends when its
  owner's token expires); [0110][110] §1 (one `token.list` answer for viewers and operators).
- **Leaves as they are:** ADR 0003, 0036, 0046 and 0140. Join tokens are for ADR 0142
  (PR #2815) §9 to decide.

## Context

**Goal: a token ends unless someone decided otherwise, and nobody is surprised by the end.**

| Today, read in the code | It matters because |
| --- | --- |
| A token without `--expires-in` never ends, and `token list` does not say if it is still used | Forgotten tokens stay |
| Every client makes tokens through one operation. No HTTP route does, but a remote operator session can | The default has one place |
| A lease outlives its token, but the holder can no longer renew or release it, so it runs to its TTL | A token that ends during a job costs that job |
| The holder first hears of the end from a 401: `Token <id> expired at <time>`. The holder of a handed-over lease gets "Unknown bearer token" | Nobody can act before |
| The token's id is the requester and the lease owner | A new token cannot reach the old one's leases |

**ADR 0093 rejected a default** because it would break every setup that makes a token once, such as
the local agent-device profile. This ADR overrules that. Such setups now hear of the end when the
token is made and again before it comes, and one command moves it without touching the setup. Those
that exist are left alone, and the local profile's token is made below the operation, out of reach.

## Decision

1. **A new `agent`, `viewer` or `operator` token lasts 90 days.** `--expires-in` takes another time,
   or `never`. The daemon applies the default in `token.create`. One release earlier, `token create`
   without the flag already prints a `notice`: from the next release this ends after 90 days; pass
   `--expires-in` or `never`. The release notes say it too. From then on the `notice` names the end.
2. **Existing tokens do not change.** One without an end never gets one by itself.
3. **`simlock token renew <id> [--expires-in]` moves the end and keeps the id and the secret**, so the
   holder changes nothing and keeps its leases.
   - Without the flag the end is 90 days from now, or stays if it is later or `never`. Only the flag
     shortens, or gives an old token its first end.
   - It moves open connections too. The registry that closes them on a revoke already knows them by
     token; it takes over their expiry timer, in place of one timer in each.
   - An expired token can be renewed for 30 days after its end, then only replaced.
   - A handover credential made for the token's lease works again too, as long as that same lease is
     still live. So one renewal repairs the whole job, and nothing new is stored. An old copy of the
     credential works again as well. It still ends with its lease and when the token is revoked.
   - Only an operator may. Worker tokens and the local agent-device token are refused.
   - **After a leak, revoke; never renew.** Renewing makes every copy of the secret work again. The
     command's help and the docs say so.
4. **To change a secret**, make a new token, give it to the holder, wait until the old one is no longer
   used, and revoke it. Both work meanwhile, so jobs that read their token at the start see no gap. A
   lease held across the change is ended with the old token.
5. **The operator is told 14 days ahead. That is the safety net**, since few scripts read a header.
   - `doctor` warns from then until 30 days after the end, and names `token renew`.
   - `token.expiring` is emitted 14 days and 1 day before. What was sent is stored for each end, so a
     restart or a clock set back repeats nothing. A daemon that was down sends only the latest one
     due, also when the end has passed. A clock that is ahead warns early, and ends tokens early, as
     it does today.
   - A token given less than 30 days gets no warning, here or below.
6. **The holder is told too, where there is a place for it:**

   | Holder | Before the end | After it |
   | --- | --- | --- |
   | HTTP | A `Simlock-Token-Expires` header | The 401, which adds: ask an operator for `simlock token renew <id>` |
   | CLI, `@simlock/e2e` | One line a run, on stderr or in the job's log | The same words, also for a local `--token` |
   | `simlock mcp` | An MCP log message, which the client may not show | The same words, from the next tool call |
   | Node client | Nothing by itself: `identity.get` gains `expiresAt` for whoever asks | The same words in the error |
   | Console | A line in the sidebar | The token form, with the reason |
   | A handed-over lease | The same as its transport, with the owner's end | A 401 that says the owner's token expired |

7. **`token list` shows operators `lastUsedAt`.** A use is an accepted request or sign-in, or an open
   connection. A handed-over lease counts for its owner's token, since revoking that ends it. The time
   is exact in memory and is written to `state.db` at most once an hour for each token, open
   connections included, and at a stop. A crash can lose an hour; a failed write refuses nothing.
   Viewers do not see it, since a label often names a person.
8. **No address is kept.** Behind the documented HTTPS proxy it is the proxy's. A list of trusted
   proxies would fix that, but a mistake in it lets a caller choose what is recorded, and an address
   is a person's data. The proxy's log has it.
9. **`doctor` accepts a deliberate `never`.** A token made or renewed with `never` is marked so and
   is not named. An operator token from before, with no choice recorded, is, as today. The advice
   becomes `token renew <id> --expires-in 90d`, or `never` to keep it.
10. **A literal `--token` keeps working, with one `notice` line on stderr** that names the other
    ways. It is not refused later: `--token "$SECRET"` in a CI job looks the same to us, and on a
    machine with one user it shows the token to nobody new.
11. **`token.created`, `token.renewed`, `token.revoked` and `token.expiring` may go to a webhook**, if a
    destination lists them. It gets the token's id, role, label and end, and who made the change,
    which can be a person's id; never the secret. Nothing groups them: a token for each CI job is two
    messages a job. A destination's queue holds 100 and drops its oldest, so the docs say to give
    token events a destination of their own. `lease.handover-created` stays out: one for each lease.

### What it does not protect

- **A token before its end**, which only `token revoke` stops, and tokens with `never`.
- **A token renewed by habit.** `lastUsedAt` helps an operator decide; it decides nothing.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Holders of existing tokens | They work as before, unless an operator gives one an end. Operators see its last use | Yes |
| CI with a token made after the update | It ends after 90 days. If nobody renews it, jobs fail with a 401; for 30 days one command repairs that | No: renew, or `never` |
| Scripts that make tokens | A `notice` one release ahead, then an end they did not ask for | No: pass `--expires-in` |
| Scripts with a literal `--token` | One more stderr line. One that takes any stderr output as failure breaks | No: a file or the variable |
| Operators | Last use, warnings, one more command. Their own new tokens end | Last use starts empty |
| Gateways with webhooks | Nothing until a destination lists a token event. Before going back to an older release by hand, remove those names: it does not start with an event it does not know | No |
| Agents and people on the daemon's machine who pass and make no token | Nothing | |

## Order of work

One release with everything but the default, and with the notice of decision 1. The default in the next.

## Consequences

- The protocol version moves. A last-use write is about 4 KB: 50 busy tokens write 5 MB a day.
- The security page advises 7 days for CI. It changes: 90 days with warnings for a secret stored in
  CI, and a short life for a token made for one job. 90 is for when nobody chose.
- Our tests read a token from stdout, so the notice of `token create` does not reach them.
  `e2e/identity.test.ts` expects an empty stderr with a literal `--token` and changes.

## Alternatives

- **Refuse `token create` without `--expires-in`.** Every script that makes tokens breaks at once.
- **Let an expired token still renew its leases.** An end would then not be one.
- **A default end for viewer and operator tokens only.** CI would never stop for it, but an agent
  token can run commands on a worker, and those would stay without an end.
- **30 days for operator tokens.** Shorter for the widest role, and three times the renewals.
- **`token rotate`, a new secret under the same id.** Every holder needs the new secret, and two are
  valid for a while. Decision 4 changes a secret without a new command.
- **Renew an expired token at any time, or never.** At any time, an old, forgotten secret can come
  back. Never, each missed date means a new secret in every place that holds it.

[33]: 0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md
[35]: 0035-a-gateway-sends-chosen-fleet-events-to-webhook-destinations.md
[81]: 0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md
[93]: 0093-an-agent-or-operator-token-may-carry-an-expiry.md
[98]: 0098-a-lease-owner-hands-one-lease-to-an-agent-with-a-credential-that-dies-with-it.md
[110]: 0110-a-viewer-role-reads-the-fleet-without-changing-it.md
