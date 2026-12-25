# 0125. A daemon may update itself, and a gateway rolls its fleet

- **Status:** Accepted
- **Date:** 2026-12-15
- **Issue:** [#2430](https://github.com/callstackincubator/simlock/issues/2430)
  (request [#2285](https://github.com/callstackincubator/simlock/issues/2285))
- **Supersedes:** [ADR 0042](0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md)
  §12's "never an automatic update". Narrows ADR 0042 §13 (a gateway's
  automatic update also updates the worker it shares an install with)
  and §3 (a gateway's rollout holds workers out of routing, apart from
  the drain set). Rests on [ADR
  0126](0126-a-gateway-serves-workers-one-release-older.md).

## Context

ADR 0042 built the update: one frozen call, a detached updater, a
rollback. It chose a daily notice and no automatic update. Operators
whose hosts serve agents around the clock never read the notice.

Fleets elsewhere are updated in one shape. Kubernetes updates its control
plane first and lets nodes trail it; Elasticsearch takes one node out,
upgrades it and waits for health before the next; Nomad updates
`max_parallel` at a time behind a canary, with a deadline to become
healthy; GitHub's self-hosted runners update themselves between jobs;
Renovate waits until a release is old enough. What they share: a bounded
mix of versions, the coordinator first, one machine at a time while it is
idle, health checked at each step, stop on failure.

ADR 0126 gives Simlock the bounded mix: a gateway serves workers one
release older. Two more facts shape the rest:

- An update that waits for leases refuses every new lease while it waits
  (ADR 0042 §3), so it must not start before the machine is idle.
- A gateway restart loses waiting fleet requests, and a gateway and a
  worker of one user on one Mac share one install.

## Decision

1. **Opt-in, by config.** `update.auto` is `off`, `latest` or `patch`.
   Turning it off is the pin. It rides on the daily check (ADR 0042 §12).
   In a fleet the gateway's setting decides; a drained worker is left
   alone, so the drain pins one worker.
2. **A release must be old enough and not withdrawn.** Only a release at
   least `update.minAgeMs` old (3 days by default) and not deprecated on
   npm is taken: the newest that qualifies. Deprecating a release on npm
   keeps the daily check from picking it from then on. A pick already
   made is kept until the next daily check, and a worker still gets its
   gateway's own release even if that one is deprecated.
3. **An optional daily window** in local time, `HH:MM-HH:MM`.
4. **A lone worker updates only when idle**: no lease and no request
   waiting, in the window. It never refuses a lease to wait for that.
5. **A joined worker never updates itself.** Its gateway decides, and
   always updates it to the gateway's own release.
6. **The gateway goes first.** It updates itself only when every worker
   it counts (connected, undrained, and not the worker on its own Mac,
   which it updates with itself) is at its release or newer and no
   fleet request waits. It steps: it takes the newest allowed release
   whose published oldest worker is at or before its own release, so a
   fleet several releases behind climbs one release window at a time,
   each step a full rollout. With no counted worker it takes the newest
   allowed release, whatever its oldest worker.
7. **Then a canary, then the rest.** The worker behind the gateway that
   holds the fewest leases is held out of routing, updated once idle, and must be back on
   the new release, connected and running within 30 minutes, and stay so
   for 10. Then the rest, `update.maxUnavailable` at a time (1 by
   default), fewest leases first. A worker still busy 30 minutes after
   its hold is released and skipped until the next window, or the next
   day when there is none; a worker that refuses the update for its
   install, or answers `UPDATE_RESOLVE_FAILED` because its npm cannot
   resolve the release, is skipped too, and either keeps the gateway on
   its release. So is one that answers `UPDATE_DOWNGRADE` or
   `UPDATE_DATABASE_NEWER` ([ADR
   0147](0147-an-update-installs-only-a-release-it-has-checked-and-an-older-one-only-when-asked.md)
   §7, §8): that is about this one machine, not the release. A worker that answers `DAEMON_STOPPING` is sent the
   update again on the next tick. The hold is apart
   from the drain set; a drained worker is left alone.
8. **A failure halts; a skip does not.** A worker or the gateway failing
   its update, any other refusal, or a worker not healthy in time, stops the rollout: holds are
   released, nothing more is sent, the gateway takes no newer release,
   the fleet serves on two releases, an event and an alert go out, and the
   halt is kept until the operator resumes. There is no fleet-wide
   rollback: each machine's own rollback stays.
9. **The window bounds starts, not finishes.** At its end nothing new is
   held or sent; what was sent finishes. An `incompatible` worker behind
   the gateway is updated at once: it serves nothing until then.
10. **One Mac, both roles.** When the gateway's turn comes and its worker
    runs on the same install, the gateway holds that worker until idle,
    and one updater installs, stops both, starts both and if need be
    rolls back both.
11. **The operator sees and steers it.** `update status`, `pause`,
    `resume` and `now` (start outside the window), on the CLI and HTTP;
    the console shows it and resumes a halt. Skips, halts and the end are events that alerts can
    carry.

Shapes, messages, limits and stored state are in the feature's design
([#2430](https://github.com/callstackincubator/simlock/issues/2430)).

```mermaid
sequenceDiagram
  participant G as gateway 0.11
  participant A as worker A
  participant B as worker B
  Note over G: window open, 0.12.0 is 3 days old, every worker on 0.11
  G->>G: update itself to 0.12 (serves 0.11 workers)
  G->>A: hold, wait for idle, daemon.update 0.12.0 (A has the fewest leases)
  A-->>G: back on 0.12.0, healthy 10 min
  G->>B: hold, wait for idle, daemon.update 0.12.0
  alt B fails
    Note over G: halted, alert, fleet serves on 0.11 and 0.12
  else B back
    Note over G: fleet.update-finished
  end
```

## Alternatives rejected

- **Workers first, gateway last.** Each updated worker would be ahead of
  its gateway, which ADR 0126 does not allow.
- **The whole fleet at once.** A full outage for every release; kept only
  as what an operator does by hand when a release closes ADR 0126's
  window.
- **Every joined worker updates itself.** Ordering, health checks and
  halting need one coordinator.
- **Wait for leases with no limit, or force at the window's end.** The
  first can refuse leases for hours; the second breaks held leases' calls
  for the length of the restart.
- **Update the gateway only when no lease is held anywhere.** A busy
  fleet would never update. Calls through the gateway to held leases
  fail for the length of its restart, as for a manual gateway update;
  the window is where an operator puts that.
- **Roll the fleet back on a halt.** Each machine already rolls itself
  back; the fleet keeps serving on two releases, which ADR 0126 allows.
- **A stored pin, or any semver range.** Turning the setting off and the
  two policies cover what was asked.

## Consequences

- A host whose leases never all end in its window never updates; status
  says why.
- A release that starts but misbehaves can still reach opted-in hosts
  after the age wait; the canary and npm deprecation narrow that.
- A halted fleet stays on two releases until the operator acts.
