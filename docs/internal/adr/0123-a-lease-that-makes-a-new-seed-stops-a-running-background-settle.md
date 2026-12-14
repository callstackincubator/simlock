# 0123. A lease that makes a new seed stops a running background settle

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-14
- **Issue:** [#2403](https://github.com/callstackincubator/simlock/issues/2403) (request [#2252](https://github.com/callstackincubator/simlock/issues/2252))
- **Narrows:** [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §2 ("A lease that arrives during a settle does not stop it").

## Context

A settle starts only when no boot is under way (ADR 0090 §2), but a lease
that arrives while it runs does not stop it. When that lease needs a seed
that does not exist yet, the seed's first boot runs beside the settle's
copy, which does its own first-boot work.

Measured on #2252 (Apple silicon, 10 cores, API 36): the Android seed's
first boot took 144 s with nothing else running. Started 8 s after an iOS
settle, it did not finish within the 300 s boot limit. The lease failed
with `PROVISION_FAILED` and the seed was thrown away.

A settle is optional work that can be done again. Almost every lease of a
virtual device makes a new one, though, and ADR 0119 settles Android seeds
beside leases that come and go. If each of those leases stopped the
settle, a busy worker would never finish one.

## Decision

### 1. A lease that has to make a new seed stops a running background settle

When a lease needs a new simulator or emulator and its kind has no seed it
can copy (none exists, or the one there is stale), a running background
settle is stopped, whatever the platform of either. It is the same stop
memory pressure uses: the quick seed stays usable, the stop is no failure,
and the seed is settled again later by the rules of ADR 0107 and ADR 0119.

Every other lease runs beside the settle, as before: one that copies a
seed, takes a device that exists, copies a baseline, makes a Redroid
container, or leases a physical device. A `--no-wait` request on a full
worker is refused and stops nothing: it takes no slot, so the settle goes
on. ADR 0119 §2 repeats the line this narrows; its own rules, when a
settle starts and when it saves, do not change.

```mermaid
flowchart TD
  A[A lease is asked for] --> P{A baseline, a Redroid container or a physical device?}
  P -- yes --> K[The settle goes on]
  P -- no --> B{Is there a seed it can copy?}
  B -- yes --> K
  B -- no --> N{Is it a no-wait request on a full worker?}
  N -- yes --> R[The request is refused; the settle goes on]
  N -- no --> C{Did simlock seed ask for the settle, or does a call wait for it?}
  C -- yes --> K
  C -- no --> D{Is the settle already saving?}
  D -- yes --> F[It finishes]
  D -- no --> S[It stops; its quick seed is settled later]
```

### 2. A settle an operator waits for goes on

A settle that `simlock seed` asked for, or that a `simlock seed` call
waits for, is not stopped.

### 3. The lease does not wait for the stop

With a free slot the lease starts its seed make at once, while the settle
stops. With none it waits, as any lease does, and takes the settle's slot
once the settle has ended.

### 4. A settle that is already saving finishes

Saving is the last step and it is short. Stopping there would throw away
the whole settle.

## Consequences

- The first lease of a kind no longer shares the machine with a whole
  settle. It happens about once per kind, so settles still finish.
- That first lease is faster. With a prototype on one Mac (10 cores, iOS 27.2,
  API 36), a first Android lease asked 8 s into an iOS settle was granted
  after 87.7 s with the stop and after 247.9 s without it. It was one run
  each, at a machine load of 48 to 67 when the lease was asked. The failure
  of #2252 did not happen in either, so that the stop prevents it is
  likely, not shown.
- The work of the stopped settle is lost, at most one settle per new seed.
- A lease that copies a seed still shares the machine with a settle, and
  on a full worker it still waits for the settle's slot (ADR 0119 §2).
- A seed make beside a settle an operator asked for can still run out of
  time.

## Alternatives considered

- **Stop a settle for every lease that needs a new device.** Rejected:
  nearly every lease does, so on a busy Android worker no settle would
  finish, which is what ADR 0119 fixed.
- **Stop only iOS settles for every such lease, and Android ones for a
  seed make.** Rejected: two rules, and no measured gain for a lease that
  copies a seed.
- **A longer limit for a seed's first boot.** Rejected for now: the lease
  would still be slow, and the settle is the work that can wait.
