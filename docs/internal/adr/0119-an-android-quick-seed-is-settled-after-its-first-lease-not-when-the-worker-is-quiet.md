# 0119. An Android quick seed is settled after its first lease, not when the worker is quiet

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-13
- **Issue:** [#2307](https://github.com/callstackincubator/simlock/issues/2307) (request [#2295](https://github.com/callstackincubator/simlock/issues/2295))
- **Narrows:** [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §2 (a settle starts only when the worker is quiet) and its Consequence
  "a worker that is never quiet never settles in the background";
  [ADR 0107](0107-a-seed-settle-waits-for-signals-not-fixed-times.md) §1
  (the quiet rule) and its Consequence that repeats ADR 0090's.

## Context

A quick seed is saved right after its first boot (ADR 0090 §1). Each
copy of it redoes the first-boot work during a lease. Core settles it
only when the worker is quiet (ADR 0107 §1): no boot under way, a minute
after the last boot ended or device left, and no device booted in the
last 5 minutes. A worker that serves leases all day is never quiet. Its
quick seeds stay quick, and every lease pays for that. ADR 0090 accepted
this and left it to the operator to run `simlock seed`.

Measured on one Mac (Apple M1 Pro, 10 cores, emulator 37.2.13, API 36
`google_apis`, Pixel 9). Four snapshot boots of each seed, one emulator
at a time, headless, on an idle machine. Medians, posted on #2295:

| Seed | CPU-s in the first 60 s | Share of a core from 60 to 90 s |
| --- | --- | --- |
| Quick | 215 (205 to 234) | 99 % |
| Settled | 18.9 (18.6 to 20.6) | 26 % |

Settling that seed by hand took 2 to 2.5 minutes. On iOS, ADR 0090
measured a smaller gain: a settled copy still does about a minute of
first-boot work, and an iOS settle runs longer. The early settle was not
measured on iOS.

## Decision

### 1. An Android quick seed's background settle skips the quiet rule

A background settle of a seed whose driver settles early (Android)
starts at the first check after the seed's first lease, once:

- no settle is running, memory pressure is `none` and free disk is at or
  above the threshold (ADR 0090 §2, unchanged);
- no creation, boot or rewarm reservation is under way (ADR 0107 §1's
  first gate, unchanged);
- no lease request for a virtual device is open on the worker (§2);
- the seed is not in a failed settle's one-hour delay (unchanged);
- a creation reservation is granted (ADR 0090 §2, unchanged).

The minute after the last activity and the 5 minutes after a device's
boot do not apply to it. The settle runs beside the first lease's
device; both do first-boot work for those minutes.

An iOS quick seed keeps the quiet rule of ADR 0107 §1. When both
platforms have a candidate and the worker is not quiet, only the
Android ones may start. When it is quiet, the seed with the most leases
goes first, as before.

### 2. No background settle starts while a lease request waits

A background settle, on either platform, starts only when no lease
request for a virtual device is open on the worker. A settle takes a
device slot for minutes. A lease that is waiting goes first. A request
for a physical device does not count: it never needs a slot. A lease that arrives
after a settle has started waits for a slot, as today (ADR 0090 §2: a
lease does not stop a settle).

`simlock seed` skips this gate, as it skips the quiet rule (ADR 0090 §4).

```mermaid
flowchart TD
  A[Check] --> B{Settle running, memory or disk pressure?}
  B -- yes --> W[Wait]
  B -- no --> C{Boot or creation under way, or a virtual lease request open?}
  C -- yes --> W
  C -- no --> D{Worker quiet?}
  D -- yes --> E{A leased quick seed, not in its failure delay?}
  D -- no --> F{An Android one, not in its failure delay?}
  E -- no --> W
  F -- no --> W
  E -- yes, most leases first --> G{Reservation granted?}
  F -- yes, most leases first --> G
  G -- no --> W
  G -- yes --> H[Settle it]
```

## Consequences

- On a busy Android worker, a new seed is settled about 2 to 3 minutes
  after its first lease is granted, instead of never. Leases after that
  copy a settled seed.
- The first lease's device shares the CPU with the settle's device for
  those minutes, and one device slot is taken. A lease that arrives then
  may wait up to the length of a settle, once per new seed.
- A worker whose queue never empties still never settles in the
  background. Its operator runs `simlock seed`.
- An upgrade settles the Android quick seeds that already have leases,
  one after another, as the gates allow. So does a change that remakes
  every Android seed, such as a new emulator setting in the seed's stale
  check.
- iOS is as before, except that a waiting lease now holds its settle too.

## Alternatives considered

- **Wait 5 minutes after the first lease's device booted, ignoring other
  activity.** Rejected: the first lease does not share the CPU, but every
  lease in those 5 minutes still copies the quick seed.
- **The same rule on iOS.** Rejected for now: not measured, a smaller gain
  per copy and a longer settle. It can follow once measured.
- **Stop a running settle when a lease would otherwise wait for its
  slot** (as #2252 proposes for a seed make). Rejected: on a full worker
  the settle would never finish.
- **Take a free slot even while leases wait.** Rejected: a waiting lease
  would wait for a settle it did not ask for.
- **A config key to turn the early settle off.** Rejected: nothing yet
  calls for one; `simlock seed` and the existing gates cover the cases
  found.
