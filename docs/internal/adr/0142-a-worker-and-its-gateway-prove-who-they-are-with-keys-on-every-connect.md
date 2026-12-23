# 0142. A worker and its gateway prove who they are with keys on every connect

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet. Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0005][5] §3 (which `gateway.url` is accepted), §4 (the token on every
  dial), §5 (every admin operation), §8 and §25 (what a join token does), §22 (more reasons
  for `worker.rejected`), §31 (an unmatched version) and decision 2 (a new operation works
  over the uplink "for free"); [0036][36] §1 (one more file beside `state.db`); [0042][42]
  §5 (which version an update over the uplink installs); [0093][93] §1 (a join token takes
  no lifetime); [0099][99] §5 (what the uplink may set); [0132][132] §1 and §2 (a migration
  only renames or removes), as ADR 0141 (Proposed, PR #2814) does.
- **Leaves as they are:** ADR 0028, 0034, 0039, 0081, 0097, 0109, 0122 and 0126, and the
  proposed 0125 (PR #2432): its rollout only sends newer releases.

## Context

**Goal: a worker proves it holds its key, a gateway proves it is the one the worker joined,
and the gateway can do on a worker only what a fleet needs.**

Today a join token, pinned to one worker id, opens the uplink. The worker takes the gateway
in its config as `admin`. Simlock does no TLS: a proxy in front of the gateway does, so the
gateway never sees the TLS connection.

Tried with Node 24 and the pinned `ws`, on loopback:

| Trial | Result |
| --- | --- |
| Ed25519 from `node:crypto` | sign 0.03 ms, verify 0.07 ms, a new key pair 0.03 ms; no new dependency |
| The exchange below | joins; the same proof again, another key, or the gateway's proof sent back is refused |
| A second connect: first link answers a ping; its process was killed; it is silent | refused in 1 ms; joins in 1 ms; joins after the 3 s wait |
| The longest `device.exec` input as JSON | 48 MiB |

## Decision

1. **Each side has an Ed25519 key pair**, in an owner-only file beside `instance.json`. Not
   in `state.db`: an update that goes back restores an older copy of that.
2. **Every connect is a challenge and two proofs**, on the uplink's own path and before the
   WebSocket opens, so nothing unproven reaches the daemon protocol. Each proof signs one
   fixed list: which side signs, the proof's version, a fresh random value from each side,
   the worker id and key, the gateway's instance id and key, and both protocol ranges. The
   gateway's value works once and for 30 seconds, so a recorded proof is worth nothing. Each
   side holds the other to the protocol range it signed.

```mermaid
sequenceDiagram
  participant W as Worker
  participant G as Gateway
  W->>G: connect: worker id, key, random value (no token)
  G-->>W: 401 with id, key, random value, "token needed?", proof
  Note over W: another gateway, or no proof: stop, log why, retry later
  W->>G: connect: proof, and the token if needed
  alt key pinned and proven, or a first join with a valid token
    G-->>W: WebSocket opens, then hello as today
  else
    G-->>W: refused, worker.rejected with the reason
  end
```

3. **The first join pins both keys.** The gateway keeps the worker's key with its token's
   row, so `token revoke` still cuts the worker off and forgets the key. The worker keeps
   the gateway's key with a hash of the token it joined with. A changed `gateway.token`
   makes it learn the gateway again; a changed `gateway.url` alone does not. A first join
   waits until both daemons run, so an update that goes back by itself has pinned nothing.
4. **A pinned key is never traded for the token.** For a worker with a pinned key the
   gateway takes only that key, whatever the versions say. A worker on this release sends
   its token only after the gateway's proof, and serves no gateway without one. A link that
   joined with a token alone and then speaks this release's protocol is closed.
5. **The first live link stays.** On a second, proven connect for a connected worker, the
   gateway pings the first link. An answer within 3 seconds: the second is refused as
   `already-connected`. No answer: the first is closed and the second joins. A link whose
   process ended is already closed, so a restart does not wait. The rule holds for workers
   without a key too.
6. **`gateway.url` is `wss://`, or `ws://` on this machine.** Anything else needs
   `gateway.allowInsecure: true`. A change to the address is checked at once, a start before
   the first dial. An upgrade keeps the old default with the *pinned default* of ADR 0141
   §7, only where a remote `ws://` address is in use, and only for that address. If 0141 is
   not accepted, this feature brings that mechanism.
7. **The uplink may call a closed list**, below. Everything else is refused, settings,
   tokens, `nuke.run` and `cleanup.run` included. A new operation is refused until it is
   listed; a test compares the list with the gateway's calls.
8. **An update over the uplink installs only a newer version**, unless the worker sets
   `gateway.allowDowngrade`. An older release cannot use a pinned key, so going back can cut
   a worker off.
9. **An unused join token expires after 24 hours**, or after `--expires-in`. Once used it
   has no lifetime: it is only the record of the membership.
10. **The worker limits what it reads from the uplink** to 64 MiB a message and a line,
    above the 48 MiB measured.

### What a gateway sends today, and so the list

| Operation | Started by |
| --- | --- |
| `hello`, `status.get`, `list.get`, `catalog.get`, `config.get` without secrets, `baseline.list`, `events.subscribe`, `events.unsubscribe`, `events.replay`, `relay.cancel` | the gateway |
| `worker.drain`, `worker.undrain` | an operator (CLI, HTTP, console); the gateway at each connect |
| `daemon.update` | an operator (CLI, HTTP, console); the gateway to read an `incompatible` worker |
| `component.install`, `baseline.save`, `baseline.remove` | an operator (CLI, HTTP); the gateway also installs, under `gateway.downloads` |
| `lease.request`, `lease.renew`, `lease.release` | an agent or operator (CLI, HTTP, MCP; release also in the console); the gateway releases a grant that came too late |
| `device.exec`, `device.rotate` | the lease's holder or an operator (CLI, HTTP, MCP) |
| `relay.request` to `files`, `agent-device`, `stream`, `input`, `tunnel` | a caller over HTTP; `files` and `tunnel` also by CLI, `stream` also in the console |

### Mixed versions (ADR 0126) and going back

| Gateway, worker | First join and later connects |
| --- | --- |
| New, new | Key and token once, then the key alone |
| New, one release older | The token, as today, while no key is pinned for that worker. `worker list` shows it without a key. From the next release such a link may only be updated |
| Older, new | The worker does not join and keeps its token to itself. Its log says to update the gateway, which lists it as `disconnected`, not `incompatible` as today |
| New, a worker put back to an older release | Refused if its key is pinned. Revoke its token and set a new one |
| Gateway put back | It refuses the newer `state.db`, as today. With an older copy it runs, but workers on this release refuse it until they are put back too |

### Copies, losses and moves

| What happened | Outcome | Way out |
| --- | --- | --- |
| A machine cloned after it joined | The first connected stays, the other is refused. With the first one off, the copy passes for it | On the copy, a new Simlock folder and its own token |
| Worker folder restored without the key, or key lost | Refused: another key is pinned | Revoke its token, set a new one |
| Host renamed, or the worker's folder restored with its key | Joins as before | |
| Worker moved to another gateway | Joins with that gateway's address and token, and learns its key | |
| Gateway's `state.db` lost | Its tokens are gone, as today | A new token on each worker |
| Gateway's `state.db` restored | Keys missing from it are pinned again with the token. Tokens are as the backup had them, as today | Revoke again what was revoked since |
| Gateway folder or key lost | Workers refuse the new key, even if `state.db` was kept | A new token on each worker. Back up the whole folder |
| Token revoked and made again | The link closes; the new token pins the key again | |
| Two daemons, one folder | On one machine the second does not start, as today. On two machines: as a clone | One folder for each machine |

### What it does not protect

- **Traffic at a proxy that ends TLS.** The proxy can read and change what passes; with
  `ws://`, so can the network. The proofs say who is at each end when a link opens. They
  cannot be bound to the TLS connection, which the gateway does not see.
- **The first join.** The token vouches for the worker, and TLS for the gateway.
- **A copied key.** It is as safe as the user account the daemon runs as.
- **A worker from its gateway's operators.** They still use its devices and update it.
- **What a worker reports** about leases and events: a second ADR.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| A fleet on `wss://`, or on one machine | One more round trip per connect. `worker list` shows who has a key | Yes: keys are made and pinned at the first connect once both sides are updated |
| Existing workers on a remote `ws://` address | They keep working, also on a VPN; `doctor` warns, as today. A new address needs `wss://` or the setting | Yes, the pinned default |
| New workers on a remote `ws://` address, a VPN included | The daemon does not start without `gateway.allowInsecure` | No |
| Who updates a worker before its gateway | The gateway shows it as `disconnected` and cannot update it | No: update the gateway |
| Who skips a release on a worker | It takes no leases, as today, and can still be updated from the gateway | No: update it |
| Who restores or rebuilds a gateway without its key | Every worker needs a new token | No |
| Who makes join tokens ahead of time | They expire. Tokens unused at the upgrade get 24 hours from then | Yes, or pass `--expires-in` for new ones |
| Who sends a worker back with `worker update --version` | Refused | No: on the worker, or with the setting |
| Workers with no gateway | Nothing | |
| Agents | Their calls stay the same. A worker whose network dropped may be back up to 3 seconds later | |

## Order of work

First decisions 6, 7, 8 and 10. Then the rest, in one protocol change shared with the ADR on
worker reports; one release later, links without a key only update.

## Consequences

No command to rotate a token is needed: after the first join the token opens nothing, and
`token revoke` with a new token replaces a key.
**Not proven:** the exchange through real proxies, which must pass the 401's body on; a real
sleep and network change; Node 22; Windows file rights.

## Alternatives

- **mTLS with client certificates.** The proxy ends TLS, so the gateway would have to trust
  what the proxy says, and each fleet would run its own CA.
- **A signed short-lived token.** Still a bearer secret, and sleep breaks its refresh.
- **A shared secret with HMAC.** The gateway would have to store a secret that opens links;
  today it stores a hash, and with keys only a public key.
- **Tailscale or another VPN.** Still supported underneath. It names machines, not daemons.
- **Our own encryption inside the WebSocket.** It would cover the proxy, but `node:crypto`
  has no ready protocol for it, and we should not build one.

[5]: 0005-gateway-and-worker-modes.md
[36]: 0036-daemon-state-is-a-sqlite-database-whose-tables-each-owner-keeps.md
[42]: 0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md
[93]: 0093-an-agent-or-operator-token-may-carry-an-expiry.md
[99]: 0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md
[132]: 0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md
