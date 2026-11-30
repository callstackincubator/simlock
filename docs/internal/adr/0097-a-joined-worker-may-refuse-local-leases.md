# 0097. A joined worker may refuse local leases

- **Status:** Accepted — not yet implemented
- **Date:** 2026-11-30
- **Issue:** [#1966](https://github.com/callstackincubator/simlock/issues/1966) (request [#1247](https://github.com/callstackincubator/simlock/issues/1247)). The key, the error and its message are in the feature's design tables.
- **Narrows:** [ADR 0005](0005-gateway-and-worker-modes.md) requirement 12
  ("Local agents on the worker machine keep using the worker's own queue"),
  decision 9 ("A joined worker keeps serving its local clients"),
  requirement 31 (an incompatible worker "keeps serving its own local
  clients") and the Users line "Keeps using their local simlock exactly as
  today", on a worker whose operator turns it on. Such a worker refuses
  local leases while incompatible too (decision 2).
- **Depends on:** [ADR 0081](0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md).

## Context

A joined worker has two lines: its own queue, for local requests, and the
gateway's. A freed device goes to the head of the worker's queue, and the
gateway sends a virtual request only to a worker whose queue is empty. So a
local agent overtakes every fleet request, and a steady local line starves
the fleet. ADR 0005 accepted this for a developer's own machine. On a fleet
of dedicated machines it makes the gateway's order and timeouts mean
nothing.

Since ADR 0081 an agent on the worker machine can lease from the gateway
with a URL and a token, and then waits in the gateway's line. Nothing makes
it do so.

```mermaid
flowchart LR
  subgraph Before
    L1[Local agent] --> W1[Worker queue] --> D1[Devices]
    G1[Gateway queue] -->|queue empty| D1
  end
  subgraph After, local leases denied
    L2[Local agent] -->|refused| W2[Worker]
    L2 -->|URL and token| G2[Gateway queue]
    G2 --> D2[Devices]
  end
```

## Decision

A joined worker's operator may set it to refuse local lease requests. The
worker then starts a lease only for its gateway. The default allows them,
as before.

1. Only a new lease is refused. Leases already held stay usable: renew,
   release, device commands and baseline save go on.
2. The refusal holds while the gateway is unreachable. Serving local
   agents then would reopen the second line exactly when the operator
   cannot see it.
3. It covers every role and every device type. Every local CLI and MCP
   process is the same OS user, and the CLI reads the admin credential
   itself, so a role exempts everyone.
4. It is one line, not a security boundary: whoever can edit the worker's
   config file can turn it off.

```mermaid
sequenceDiagram
  participant A as Agent on the worker machine
  participant W as Worker (denies local leases)
  participant G as Gateway
  A->>W: lease.request over the local socket
  W-->>A: refused, naming the gateway
  A->>G: lease.request (URL and token)
  Note over G: waits in the one line
  G->>W: lease.request over the uplink
  W-->>G: grant
  G-->>A: grant
```

## Consequences

- Each agent on a worker machine needs a gateway token, unless the gateway
  runs on that machine: `--gateway` reaches it over its socket with no
  token.
- Its lease may land on another worker, and its paths are that worker's.
- A contract change: a config key and an error code.

## Alternatives considered

- **Forward a local lease over the uplink.** No token needed, but the
  worker would relay agents' identities and calls to the gateway, and every
  later call (renew, release, device commands) would have to follow a lease
  that may be on another machine. ADR 0081 already gives the same line for
  a token. Rejected by the maintainer.
- **A freed device goes to the fleet first.** Keeps two lines, needs the
  gateway to tell each worker what waits, and lets a busy fleet starve
  local agents. Rejected by the maintainer.
- **A capacity slice for the gateway** (ADR 0005, deferred). Does not give
  one line either.
