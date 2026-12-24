# 0145. A sign-in proxy gives a role only to people the settings name

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Accepted:** by the maintainer on 2026-12-23
- **Issue:** [#2844](https://github.com/callstackincubator/simlock/issues/2844).
  Messages, limits and test cases belong to the feature.
- **Narrows:** [ADR 0033][33] §2 (`forbidden` now also means a person with no role), §3 (the `role` row,
  and which `http.proxyAuth` keys go together), §4 (any caller gets an answer from `identity.get`), §7
  (what the console does with a 403) and its rejected alternative on mapping groups, reversed for
  `operator` and `viewer`; ADR 0110's Consequence that proxy sign-in stays `operator`; ADR 0132
  §1 and §2 (a migration only renames or removes), as [ADR 0141][141] does.
- **Depends on:** [ADR 0141][141] §7, the pinned default that decision 6 uses.

## Context

**Goal: whoever a sign-in proxy lets in gets the role the operator chose for them, or none.**

Today each of them is an `operator`. The console already works for a `viewer`. What the proxies put
in their signed JWT, from their documentation:

| Proxy | Groups | When a new JWT comes |
| --- | --- | --- |
| [Cloudflare Access][cf] | Only if set up, inside `custom`, where values are dropped above about 1 KB. **Cloudflare advises against authorization on custom claims that may grow large** | After the application session, 24 hours by default. It is checked against the [stored identity][cfs], so it can carry old groups until the person signs in at the provider again |
| [Google IAP][iap] | None for Google accounts. `email`, and `access_levels` inside `google` | Within about 10 minutes |
| [Pomerium][pom] | `groups`: ids and names in one list | Every 5 minutes |
| [oauth2-proxy][o2p] | Those of the provider's token. [Entra ID][entra] sends ids, and none at all above 200. [Keycloak][kc] writes paths such as `/team/ios` by default | Only with [`cookie_refresh`][o2s] set, which is off by default. Without it the person gets our `expired` refusal once the JWT ends |

## Decision

1. **`http.proxyAuth.roles` says who gets which role:**

   ```json
   { "claim": ["custom", "groups"], "operator": ["simlock-admins"], "viewer": ["eng"], "default": "none" }
   ```

   - `claim` is a name, or a list of names for a nested claim; a dot is part of a name. `"email"` works
     where a proxy sends no groups.
   - The claim is a list of strings, or a string, which is one value: a comma or space does not split
     it. Values match exactly, with their case and a leading slash.
   - The highest match wins: `operator`, then `viewer`, then `default`.
   - `default` is `none` unless set to `viewer`. `operator` is accepted only without lists: it is how to
     write today's behaviour. An unknown key in `roles` is an error.
2. **It fails closed.** A claim that is missing, cut short or of another shape can take a role away,
   never give one above `default`. That is how the design lives with Cloudflare's advice. The docs say
   to send only the groups Simlock needs, or to use `email`.
3. **`agent` cannot be given.** It is for a program and is shell access to a worker, and the console
   does not work with it.
4. **No role is a 403.** The console says who is signed in and that they have no role here, above the
   token form; today it shows the form alone. The log has the claim's name and whether it was there,
   not its values. A Simlock token still wins over the proxy, so agents, CI and workers are not
   affected.
5. **A role lasts as long as the JWT that carries it.** Each request is judged by its own JWT, and an
   open stream ends when its JWT does. A change counts from the first JWT that carries it. For a quick
   one, end the person's sign-in session at the proxy, so that they sign in at the provider again.
6. **An existing setup keeps signing in operators; a new one must name `roles`.**
   - The first start on this release decides once. If `state.db` existed before it and the config has
     `http.proxyAuth` without `roles`, `{"default":"operator"}` becomes a *pinned default* ([ADR 0141][141] §7).
     `doctor` goes on warning. Unlike the pin of ADR 0141, no later release ends it.
   - A new install gets no pin, also when its config was prepared beforehand.
   - Setting `roles` ends the pin. So does a start without `http.proxyAuth`: adding it back needs
     `roles`.
   - Without a pin or `roles`, nobody gets a role through the proxy, `config set` refuses the setting,
     and `doctor` says why. The daemon still starts, for everyone with a token.
7. **The way back in is the daemon's own machine.** Its CLI does not pass the proxy: set
   `http.proxyAuth` again and restart. An operator token works too, also through the proxy.

### What it does not protect

A wrong group at the provider, since Simlock believes the signed claim. An older release, which ignores
`roles`: after going back, the proxy's own policy must hold again.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| People behind an existing proxy | Nothing until an operator sets `roles`. Then some become viewers or get a 403 | Yes, the pinned default |
| Who sets up a proxy after the update, or adds one back | `roles` is required | No |
| Who installs from a prepared config without `roles` | People behind the proxy get a 403 | No: add `roles` |
| Agents, CI and workers, through the proxy or not | Nothing | |

## Order of work and consequences

The mapping and the console's 403 first, then the pin and the new requirement, in one release.

`doctor`'s warning about a proxy that signs in operators stays while `default` is `operator`.
**Not proven:** a real proxy's groups end to end. The Docker lane with oauth2-proxy and Dex is where to
prove one; Cloudflare, Google and Pomerium need an account each.

## Alternatives

- **Ask the proxy or the provider for groups.** Complete lists, but code for each product and a network
  call at sign-in.
- **Leave it to the proxy's own policy.** It says who gets in, not who may only watch.
- **Require `roles` of existing setups, at the upgrade or in a later release.** Whoever missed the news
  could no longer sign in through the proxy.

[33]: 0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md
[141]: 0141-a-command-run-for-a-remote-caller-is-boxed-in-to-its-lease.md
[cf]: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
[cfs]: https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/
[iap]: https://docs.cloud.google.com/iap/docs/signed-headers-howto
[pom]: https://www.pomerium.com/docs/reference/jwt-claim-headers
[o2p]: https://oauth2-proxy.github.io/oauth2-proxy/configuration/overview
[o2s]: https://oauth2-proxy.github.io/oauth2-proxy/configuration/session_storage
[entra]: https://learn.microsoft.com/en-us/security/zero-trust/develop/configure-tokens-group-claims-app-roles
[kc]: https://www.keycloak.org/admin-api/protocol-mappers
