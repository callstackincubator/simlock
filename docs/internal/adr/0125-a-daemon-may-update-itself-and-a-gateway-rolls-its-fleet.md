# 0125. A daemon may update itself, and a gateway rolls its fleet

- **Status:** Proposed
- **Date:** 2026-12-15
- **Issue:** [#2430](https://github.com/callstackincubator/simlock/issues/2430)
  (request [#2285](https://github.com/callstackincubator/simlock/issues/2285))
- **Supersedes:** [ADR 0042](0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md)
  §12's "never an automatic update". Narrows ADR 0042 §13 (a gateway's
  automatic update also updates the worker it shares an install with)
  and §3 (a gateway's rollout holds workers out of routing, apart from
  the drain set).

## Context

ADR 0042 built the update: one frozen call, a detached updater, a
rollback. It chose a daily notice and no automatic update. Operators
whose hosts serve agents around the clock never read the notice, and
their hosts fall several releases behind.

Three facts shape an automatic update:

- An update that waits for leases refuses every new lease while it
  waits (ADR 0042 §3). Started on a busy host, it turns agents away
  until the last lease ends.
- A worker and its gateway talk only when their protocol ranges overlap.
  No release so far overlaps the one before it (0.10.0 is `116..116`,
  0.11.0 is `121..121`). A worker on a release its gateway cannot talk
  to is `incompatible` and gets no leases.
- A worker and a gateway of one user on one Mac run from one npm
  install, so today each refuses to update while the other runs.

```mermaid
flowchart LR
  subgraph Today
    N[daily npm check] --> S[status: newer version]
    S --> P{person notices?}
    P -->|yes| U[simlock update / worker update]
  end
  subgraph After
    N2[daily npm check] --> A{update.auto on?}
    A -->|lone worker| I[wait for an idle moment in the window]
    A -->|gateway| R[roll the fleet in the window]
    I --> U2[the same update as simlock update]
    R --> U2
  end
```

## Decision

1. **Opt-in, by config.** `update.auto` is `off` (the default),
   `latest` or `patch`. `latest` follows npm's `latest` tag; `patch`
   takes the newest release with the running version's major and minor,
   no prerelease. It needs the daily check (ADR 0042 §5 and §12), which
   now also runs the automatic update. Turning automatic updates off is
   the pin: nothing else stores a version to stay on.
2. **An optional daily window.** `update.window` is a local-time range,
   `HH:MM-HH:MM`, which may cross midnight. Without it, any time.
3. **A lone worker updates only when idle.** It starts the update only
   at a moment with no lease held and no request waiting, inside the
   window, and never refuses a lease while it waits for such a moment.
   The update is ADR 0042's, unforced: install, restart, rollback.
4. **A joined worker never updates itself.** Its gateway decides, so a
   worker cannot take itself out of its fleet by running a release the
   gateway cannot talk to.
5. **A gateway rolls its fleet.** It resolves one target version for
   the fleet and itself. If the target's published protocol range
   overlaps the gateway's own, it rolls: it holds the least used worker
   out of routing, waits until that worker holds no leases, updates it,
   and goes on to the next. Otherwise, as for every release so far, it
   holds every worker, waits until all are free, updates them together,
   and goes on. In both cases it updates itself last. A held worker is
   apart from the drain set: the rollout never drains or undrains, and an
   operator's drain survives it. A drained or disconnected worker is not
   part of the rollout. Once the gateway runs the target, a worker
   behind it is updated as soon as it is free.
6. **The window's end releases the holds.** Leases still held when the
   window closes end nothing: the gateway releases every hold, the fleet
   serves as before, and the rollout starts again in the next window.
7. **One Mac, both roles.** A gateway that shares its install with a
   running worker updates both: its updater stops that worker too,
   installs once and starts both, and rolls both back if either does not
   start.
8. **A failed version is not tried again by itself.** An automatic
   update that fails waits for a newer version, or for the operator.
   Nothing retries the same failure every night.
9. **Skips are reported, not hidden.** An install not made by
   `npm i -g`, a shared install on a worker, a window with leases held
   or a failed version is a skip with its reason, shown beside the last
   automatic update in `status`, the console and the gateway's worker
   list, and sent as an event that alerts can carry.

The release publishes its protocol range with the package, so a gateway
reads a target's range before installing it. A release without it counts
as not overlapping.

Shapes, messages, limits and stored state are in the feature's design
([#2430](https://github.com/callstackincubator/simlock/issues/2430)).

```mermaid
sequenceDiagram
  participant G as gateway
  participant W as workers
  participant U as updater
  Note over G: window opens, target 0.12.0 known
  alt target overlaps the gateway's protocol
    loop least used first
      G->>W: hold one worker, wait for no leases
      G->>W: daemon.update 0.12.0
      W-->>G: back on 0.12.0, hold released
    end
  else no overlap
    G->>W: hold every worker, wait for no leases
    G->>W: daemon.update 0.12.0 on each
  end
  G->>U: update the gateway (and a worker on its Mac)
  Note over G: window closes with leases held: release holds, try next window
```

## Alternatives rejected

- **Roll one worker at a time always.** With no protocol overlap, each
  updated worker is out of rotation until the gateway follows, so
  capacity drains to zero anyway, more slowly.
- **Every joined worker updates itself.** A worker would leave its fleet
  whenever it ran ahead of its gateway.
- **Wait for leases with no limit, or force at the window's end.**
  The first can refuse leases for hours; the second breaks the calls of
  agents whose leases are held, for the length of the restart.
- **A stored pin from `simlock update --version`.** It adds a record and
  a way to clear it; turning the setting off already says it.
- **Any semver range.** `patch` and `latest` cover what was asked, with
  no range grammar to learn or refuse.
- **Make every release overlap the one before it.** It would let the
  gateway always roll, but it binds every release; it can come later,
  and the rollout already rolls when it does.

## Consequences

- A host whose leases never all end in its window never updates; its
  status says why.
- For a release that does not overlap, a fleet is out of service for
  the length of its update, inside the window the operator chose.
- The release workflow writes the protocol range into the published
  package.
