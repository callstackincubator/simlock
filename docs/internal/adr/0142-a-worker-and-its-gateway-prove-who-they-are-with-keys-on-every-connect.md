# 0142. A worker and its gateway prove who they are with keys on every connect

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Issue:** [#2838](https://github.com/callstackincubator/simlock/issues/2838). Messages, limits and
  test cases belong to the feature that builds it.
- **Narrows:** [ADR 0003][3] §6 (`daemon.stop` at any version, for the uplink);
  [0005][5] §3 (which `gateway.url` is accepted), §4 (the token on every dial), §5 (every
  admin operation), §8 and §25 (what a join token does), §22 (more reasons for
  `worker.rejected`), §31 (an unmatched version) and decision 2 (a new operation works over
  the uplink "for free"); [0036][36] §1 (one more file beside `state.db`); [0042][42] §1
  (gateway and workers updated in any order) and §10 (any older version by name, and the
  frozen call that brings such a worker back); [0093][93] §1 (a join token takes no
  lifetime); [0099][99] §4 (`config.get` with secrets) and §5 (what the uplink may set);
  [0132][132] §1 and §2 (a migration only renames or removes), as ADR 0141 does.
- **Depends on:** [ADR 0141][141] §7, the *pinned default* that decision 6 uses.
- **Leaves as they are:** ADR 0028, 0034, 0039, 0081, 0097, 0109 and 0126, and the proposed
  0122 (PR #2384) and 0125 (PR #2432), whose rollout only sends newer releases.

## Context

**Goal: a worker proves it holds its key, a gateway proves it is the one the worker joined,
and the gateway can do on a worker only what a fleet needs.**

Today a join token, pinned to one worker id, opens the uplink. The worker takes the gateway
in its config as `admin`. Simlock does no TLS: a proxy in front of the gateway does, so the
gateway never sees the TLS connection.

Tried with Node 24 and the pinned `ws`, on loopback, with no new dependency:

| Trial | Result |
| --- | --- |
| The exchange below | joins with the token once, then with the key alone |
| A proof used twice, after 31 s, with another key or a changed field; the gateway's own proof sent back | refused |
| A second connect | refused while the first link answers a ping; joins at once after its process was killed; joins after 3 s when it is silent |
| The longest `device.exec` `stdin` as JSON | 48 MiB, before the arguments |

## Decision

1. **Each side has an Ed25519 key pair** from `node:crypto`, in an owner-only key file beside
   `instance.json`. Not in `state.db`: an update that goes back restores an older copy.
2. **Every connect is a challenge and two proofs**, on the uplink's own path and before the
   WebSocket opens, so nothing unproven reaches the daemon protocol.
   - Both proofs sign the same fields: a fixed context string with the proof's version,
     which side signs, 32 random bytes from each side, the worker's id and key, the
     gateway's instance id and key, both protocol ranges, "token needed" and the challenge's
     time. Each field is preceded by its length, so the bytes have one reading.
   - The gateway stores nothing for a challenge. It adds a MAC over the fields, made with a
     secret of the running process, and checks it when the challenge comes back. It
     remembers a challenge only once it was proven, and only until it expires.
   - A challenge works once, within 30 seconds on a monotonic clock. Each side is held to
     the protocol range it signed.
   - The gateway signs for any caller. The signature names this context, this gateway and
     its own random value, so it has no use outside this exchange.

```mermaid
sequenceDiagram
  participant W as Worker
  participant G as Gateway
  W->>G: connect: worker id, key, random value, protocol range
  G-->>W: 200, no WebSocket: the fields, "token needed", MAC, proof
  Note over W: another gateway, or no proof: stop, log why, retry later
  W->>G: connect: the challenge, proof, and at a first join the token
  alt key pinned and proven, or a first join with a valid token
    G-->>W: WebSocket opens, then hello as today
  else
    G-->>W: refused, worker.rejected with the reason
  end
```

3. **The first join pins both keys.** The gateway keeps the worker's key with its token's
   row, so `token revoke` still cuts the worker off and forgets the key. The worker keeps
   the gateway's key in its key file, with a hash of the token it joined with. A changed
   `gateway.token` makes it learn the gateway again; a changed `gateway.url` alone does not.
   A first join waits until both daemons run, so an update that goes back has pinned nothing.
4. **A pinned key is never traded for the token.** For a worker with a pinned key the
   gateway takes only that key. A worker that holds this gateway's key never sends it the
   token: if the gateway says it needs one, the worker logs that and stops. A worker on this
   release serves only a gateway that gave its proof, so the gateway is updated first: a worker
   updated before it does not join until the gateway is updated too. A worker one release older has no key
   and joins with its token, as ADR 0126 asks; one release later such a link is only
   updated. A link without a key that speaks this release's protocol is closed.
5. **A worker has one link, and gets back in quickly.** On a second accepted connect the
   gateway pings the first link. If it answers within 3 seconds, the second is refused as
   `already-connected`; if not, the second replaces it. A link whose process ended is
   already closed, so a restart does not wait.
6. **`gateway.url` is `wss://`, or `ws://` to loopback.** Anything else needs
   `gateway.allowInsecure: true`. A change to the address is checked at once, a start before
   the first dial. An upgrade keeps the old default, only for a remote `ws://` address in
   use, with the *pinned default* of ADR 0141 §7. Unlike the pins of 0141, no later release
   ends this one: it holds until the operator changes the address or sets the key, and
   `doctor` warns.
7. **The uplink may call the closed list below; everything else is refused**, the frozen
   `daemon.stop` and `daemon.restart` included. ADR 0005 §5 says the gateway's admin grant
   is not to be narrowed later: this reverses that. A new operation is refused until it is
   listed, and a test compares the list with the gateway's calls.
8. **An update over the uplink installs only a newer version**, unless the worker sets
   `gateway.allowDowngrade`. That is the worker's own say: the `--allow-downgrade` of [ADR
   0147][147] §7, given with the command, does not replace it.
9. **An unused join token expires after 24 hours**, or `--expires-in`. A used one does not.
   Tokens unused at the upgrade get 24 hours from then.
10. **A worker takes at most 64 MiB in one message or line.** The gateway measures first and
    refuses the one command that is longer, so the link and its leases stay.

### What the uplink may call: what a gateway sends today

| For | Operations |
| --- | --- |
| The gateway's view | `hello`, `status.get`, `list.get`, `catalog.get`, `config.get` without `showSecrets`, `baseline.list`, `events.subscribe`, `events.unsubscribe`, `events.replay` |
| Leases | `lease.request`, `lease.renew`, `lease.release`, `device.exec`, `device.rotate`, `baseline.save` |
| Operators | `worker.drain`, `worker.undrain`, `daemon.update`, `component.install`, `baseline.remove` |
| Relays | `relay.request` to `files`, `agent-device`, `stream`, `input` and `tunnel`; `relay.cancel` |

### Mixed versions (ADR 0126) and going back

| Gateway, worker | First join and later connects |
| --- | --- |
| New, new | Key and token once, then the key alone |
| New, one release older | The token, while no key is pinned for that worker. `worker list` shows it without a key |
| Older, new | The worker does not join. Its log says to update the gateway, which lists it as `disconnected`, not `incompatible` as today. It would get no leases either way |
| New, a worker put back to an older release | Refused if its key is pinned: revoke its token, then make a new one |
| Gateway put back | It refuses the newer `state.db`, as today. With an older copy it runs, but workers on this release refuse it until they are put back too |

### Copies, losses and moves

*New token* below means: revoke the worker's old token on the gateway if it is still there,
then make a new one and set it on the worker. The order matters: a worker id has one token.

| What happened | Outcome | Way out |
| --- | --- | --- |
| A machine cloned after its first start | A copy counts as the same worker: the first connected stays, the other is refused | On the copy, a new Simlock folder and its own token. An image made before the first start needs only a token for each copy |
| Worker folder restored without the key, or key file lost | Refused: another key is pinned | New token |
| Worker's `state.db` lost or restored | It joins as before: both keys are in the key file. The pinned `ws://` default stays if `config.json` has its visible copy, and an older `state.db` gets it again | Else set `gateway.allowInsecure` |
| Worker moved to another gateway | Joins with that gateway's address and token, and learns its key | |
| Gateway's `state.db` lost | Its tokens are gone, as today | New token for each worker |
| Gateway's `state.db` restored | Tokens and pinned keys are as in the backup. A worker whose key is missing there does not join; a token made since is gone; one unused then may have expired | New token for each of those; revoke again what was revoked since |
| Gateway folder or key lost | Workers refuse the new key, even if `state.db` was kept | New token for each worker. Back up the whole folder |
| Token revoked and made again | The link closes; the new token pins the key again | |
| Two daemons, one folder | On one machine the second does not start, as today. On two machines: as a clone | One folder for each machine |

### What it does not protect

- **Traffic at a proxy that ends TLS.** The proxy can read and change what passes; with
  `ws://`, so can the network. The proofs say who is at each end when a link opens. They
  cannot be bound to the TLS connection, which the gateway does not see.
- **The first join.** The token vouches for the worker, and TLS for the gateway. On `ws://`
  nothing vouches for the gateway then, the first join after the upgrade included.
- **A copied key.** It is as safe as the user account the daemon runs as.
- **A worker from its gateway's operators**, who still use its devices and update it, and
  **what a worker reports** about leases and events, which is for ADR 0143.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| A fleet on `wss://` or loopback | One more round trip per connect. `worker list` shows who has a key | Yes: keys are made and pinned at the first connect once both sides are updated |
| Existing workers on a remote `ws://` address | They keep working, also on a VPN, and pin keys at their next connect; `doctor` warns, as today. A new address needs `wss://` or the setting | Yes, the pinned default |
| New workers on a remote `ws://` address, a VPN included | The daemon does not start without `gateway.allowInsecure` | No |
| Fleets behind a sign-in proxy | The proxy must pass the gateway's first answer on unchanged. It is a 200, since proxies may replace error pages. `gateway.headers` goes with both requests | Yes, if the proxy does |
| Who updates a worker before its gateway | The gateway shows it as `disconnected` and cannot update it | No: update the gateway |
| Who skips a release on a worker | It takes no leases, as today, and can still be updated from the gateway | No: update it |
| Who restores or rebuilds a gateway without its key, or from a backup older than the keys | Every worker needs a new token | No |
| Who makes join tokens ahead of time | They expire. Tokens unused at the upgrade get 24 hours from then | Yes, or pass `--expires-in` for new ones |
| Who sends a worker back with `worker update --version` | Refused | No: on the worker, or with the setting; ADR 0147 §7 asks for its flag in both |
| Agents | Their calls stay the same. After sleep or a dropped network a worker needs up to about 30 seconds to notice, as today, and then up to 3 more | |

## Order of work

First decisions 6, 7, 8 and 10; then the rest, in one protocol change with ADR 0143 (Proposed, PR
#2816). Decision 6 needs the pinned default of ADR 0141 §7: whichever is built first brings it.

## Consequences

No command to rotate a token is needed: a new token replaces the pinned key.
**Not proven:** real proxies; a real sleep and network change; Node 22; Windows file rights.

## Alternatives

- **TLS alone for the gateway.** Nothing to keep, but on `ws://` no check at all.
- **The gateway key's fingerprint in the join token.** It would check the first join too, but
  tokens get longer and a worker one release older cannot join with one. It may come later.
- **A worker updated first joins with its token for one release.** It would get no leases
  either way, and would serve a gateway that gave no proof.
- **End or refuse remote `ws://` for existing workers.** A VPN under it is a documented setup.
- **mTLS with client certificates.** The proxy ends TLS, so the gateway never sees them.
- **A signed short-lived token.** Still a bearer secret, and sleep breaks its refresh.
- **A shared secret with HMAC.** The gateway would store a secret that opens links.
- **Tailscale or another VPN.** Still supported underneath. It names machines, not daemons.
- **Our own encryption inside the WebSocket.** Node has no ready protocol; we build none.

[3]: 0003-one-typed-daemon-contract-behind-every-frontend.md
[5]: 0005-gateway-and-worker-modes.md
[36]: 0036-daemon-state-is-a-sqlite-database-whose-tables-each-owner-keeps.md
[42]: 0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md
[93]: 0093-an-agent-or-operator-token-may-carry-an-expiry.md
[99]: 0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md
[132]: 0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md
[141]: 0141-a-command-run-for-a-remote-caller-is-boxed-in-to-its-lease.md
[147]: 0147-an-update-installs-only-a-release-it-has-checked-and-an-older-one-only-when-asked.md
