# 0098. A lease owner hands one lease to an agent with a credential that dies with it

- **Status:** Accepted — not yet implemented
- **Date:** 2026-11-27
- **Feature:** #1895 (request #1407). The credential's shape, the
  operations it may call, the messages and the stored columns are in the
  feature's design tables.
- **Narrows:**
  [ADR 0023](0023-agent-device-is-served-by-an-optional-edge-module.md)
  §2 ("share one id", "`allocate` becomes `lease.request`"): a lease
  handed over has two ids, and `open` with a handover credential leases
  nothing. §4 ("One simlock token is one tenant"): each
  handed-over grant has a tenant of its own, which no token reaches.
  [ADR 0026](0026-agent-device-through-a-gateway-relays-over-the-uplink.md)
  §6: a relayed call on a handed-over lease runs under that tenant, not
  the gateway's.
  [ADR 0033](0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md)
  §2 and §4: a `handover` strategy is tried before the token strategy,
  and `identity.get` gains `via: "handover"`.
  [ADR 0070](0070-test-runners-drive-a-lease-through-the-agent-device-front.md)
  §3: every call is sent with the handed-over grant's own tenant, whether
  it names a lease or not, not with one made from the principal and the
  lease id.
  [ADR 0081](0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md)
  §2 ("The token at the upgrade is the identity"): a handover
  credential's session also ends when its lease ends.
  [ADR 0026](0026-agent-device-through-a-gateway-relays-over-the-uplink.md)
  §5 and [ADR 0071](0071-a-restart-re-allocates-a-live-agent-device-lease.md)
  §4: the front's adoption after a restart rebuilds the principal's
  front-made leases, and adopts none under a handover credential.
- **Depends on:** ADR 0003, 0005, 0023, 0026, 0033, 0070, 0071, 0081.

## Context

An agent token is one principal: the token's id. Each lease made with it
is owned by that principal, and every lease route checks only that the
caller's principal is the lease's owner. So everything that holds the
token can exec on, stream, upload to, renew and release every lease of
that token. A `requesterId` per agent splits the one-lease limit, not the
access. Tokens never expire, and making or revoking one is an operator's
job.

A coordinator, such as a CI job or an agent orchestrator, leases a device
for an agent it does not fully trust. That might be an agent working on a
contributor's branch. The coordinator wants that agent to reach one
device, for as long as the lease lives, and nothing else. Today it can
only give its own token away, or ask an operator for a token per job and
remember to revoke it. Either way the agent can reach more than that one
lease, and `exec` is a shell on the worker.

```mermaid
flowchart LR
  subgraph Before
    C1[Coordinator] -->|its token| A1[Agent]
    A1 --> L1[Every lease of the token, exec included]
  end
  subgraph After
    C2[Coordinator] -->|lease handover L| H[Handover credential]
    H --> A2[Agent]
    A2 --> L2[Lease L only, no exec]
    L2 -->|ends or expires| D[Credential dead]
  end
```

## Decision

### 1. The owner makes a handover credential with its own call

A caller that owns a live lease, or an operator, asks the daemon that
granted it for a handover credential of that lease
(`simlock lease handover <lease>`, one HTTP route, one contract
operation). The answer holds an `slk_` secret, shown once, as
`token create` shows a token's. The daemon stores only its hash, beside
the tokens. A lease may be handed over more than once, and each
credential is its own. A handover credential cannot make another one.

The call comes after the grant, not as a flag on `lease.request`. A grant
is read again and again (`lease.get`, a request's event stream, a
replayed request by its idempotency key), so a secret in it would be
stored or shown more than once. A separate call works for a lease made
by any frontend, the agent-device front's included, and at any time
while the lease lives.

### 2. The credential acts as the lease's owner, on that one lease only

A handover identity carries the lease owner's principal (never an
operator's who made it) and the lease it is scoped to. Every ownership
check keeps reading the principal. Before them, two allowlists hold the
scope, so a route or operation nobody added stays refused:

- the dispatcher, on every transport (HTTP, the remote session of ADR
  0081, a gateway's dispatcher): only the listed operations, and only on
  the scoped lease; a list is cut to that lease;
- the HTTP path gate: only the lease's own paths, the lease list, and the
  identity, health, session and agent-device paths.

What the scope allows: reading and following the lease, renewing it
within `lease.maxTtlMs`, releasing it, rotating it, its screen stream and
input, its tunnels, its files, and agent-device. A tunnel reaches only the
lease's own device ports. It refuses `device.exec`, new lease requests,
another handover and every admin operation. Exec runs commands on the
worker as the daemon's user, so a credential that allowed it would not
keep an agent to one device.

Verification is its own auth strategy, `handover`, tried first (ADR 0033
§2), because a strategy's `via` must equal its name and the token strategy
refuses an `slk_` secret it does not know. `identity.get` answers
`via: "handover"` for it (ADR 0033 §4).

Because the principal is the owner's, every ownership check works
unchanged. Nothing of the coordinator's other leases reaches the agent.

### 3. It dies with the lease and with its owner's token

A handover credential binds to its lease's id and grant time, and
verifies only while that lease is live on the daemon that made it, so
there is no window after the lease ends, and a later lease under the same
chosen id does not revive it. A remote session opened with it is refused
at its next call after the lease ends, and closed. Streams, input and
tunnel sockets and agent-device calls on the lease already end with it.

When the owner is a token, the credential also ends when that token is
revoked or expires (ADR 0093), and carries the token's expiry.

Its stored row is deleted only once the daemon knows the lease ended. A
gateway's lease index is empty until its workers report, so a lease it
cannot see yet leaves the credential refused but kept.

### 4. agent-device opens on the handed-over lease, under two ids

Today the agent-device front makes the simlock lease at `open`, with the
lease id agent-device made up, so one id serves both. A handed-over lease
exists before `open`, and the agent-device CLI makes up a new id at every
`open` (it ignores `--lease-id`), so the two ids differ. The worker's host
owns both names agent-device knows a handed-over lease by:

- **The agent-device lease id.** The host puts a random id of its own in
  the `open` in place of the CLI's. agent-device's reply names the lease,
  and the CLI uses the id in the reply for everything that follows. What a
  caller sent never says whose an agent-device lease is.
- **The tenant.** Each grant gets a random one, made on the worker and
  never sent by a caller. agent-device names a session's folder by tenant
  and session, so every folder of the lease starts with the tenant and no
  other lease's does. The end of the lease removes exactly those.

`open` with a handover credential leases nothing. The front maps the two
ids: agent-device's toward agent-device, the handed-over lease's toward
simlock and in the worker's record of what to release when the lease ends.
The agent needs no lease id: the credential names the lease.

One agent-device lease is open on a handed-over lease at a time. A call
that names any other lease is refused. After a restart, the adoption of
ADR 0026 and ADR 0071 §4 still
rebuilds the principal's front-made leases for its own token, and adopts
nothing under a handover credential: the agent opens again. `close` treats
a handed-over lease as ADR 0070 §2 treats one the front made: it ends the simlock lease too, unless the agent's
`open` passed `retainOnClose`, and then close keeps both leases until a
release or the TTL. Either side may end a handed-over lease: the owner with
`simlock release` and the agent with `simlock release` or, without
`retainOnClose`, `close` or `disconnect`, which sends the same close when a
session is open. A release the agent-device CLI sends by itself (it
rejects the device it got, `connect --force`) ends only agent-device's
lease: a wrong flag must not cost the coordinator its device. The device is already chosen, so an `open` that asks for one is
refused before anything opens.

### 5. A gateway makes and checks its own

A gateway's handover credentials are the gateway's, as its tokens are
(ADR 0005). The gateway checks them, and relays calls to the worker as it
relays the owner's. A worker never sees one.

## Consequences

- A coordinator can give an untrusted agent one device without an
  operator, and without cleaning up after it.
- Every place that reads only the principal must also honour the scope:
  the two allowlists cover operations and routes, and the agent-device
  front gets its own checks, named in the feature.
- An agent with a handover credential cannot run `simctl` or `adb`
  against its device. It drives the device through agent-device, the
  stream and input, and files.
- Contract shapes change, so the protocol version moves.

## Alternatives considered

- **A flag on `lease.request` that returns the secret in the grant.**
  Rejected: the grant is re-read and replayed, so the secret would be
  stored or shown more than once, and a lease made by the agent-device
  front could not get one.
- **A new principal per credential, with the lease naming it as a
  delegate.** Rejected: every ownership check, list filter and
  agent-device tenant would have to learn a second owner.
- **A short-lived agent token per job.** It still reaches every lease made
  with it and exec, and needs an operator. ADR 0093 adds an expiry for
  the cases a lease cannot scope.
- **agent-device sends the handed-over lease's id.** Rejected: it needs
  an agent-device change, and the agent would have to pass an id the
  credential already names.
- **The CLI's id kept for agent-device's lease, and the tenant made from
  the principal and the lease id.** Rejected after two builds: ids and
  session names from the wire then decide what the lease's end removes.
  They can collide or be chosen, and after a restart they can be another
  lease's.
- **Exec allowed on request.** Rejected: one flag would turn the credential
  back into a worker shell, and the point of a handover is that it is not
  one.
