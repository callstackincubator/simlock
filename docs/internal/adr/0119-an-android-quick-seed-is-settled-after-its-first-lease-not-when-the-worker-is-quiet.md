# 0119. An Android quick seed is settled after its first lease, not when the worker is quiet

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-13
- **Issue:** [#2307](https://github.com/callstackincubator/simlock/issues/2307) (request [#2295](https://github.com/callstackincubator/simlock/issues/2295))
- **Narrows:** [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §2 (a settle starts only when the worker is quiet) and its Consequence
  "a worker that is never quiet never settles in the background";
  [ADR 0107](0107-a-seed-settle-waits-for-signals-not-fixed-times.md) §1
  (the quiet rule), its 15-minute cap after ready, and its Consequence
  that repeats ADR 0090's.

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

A settle ends when its copy goes idle, or 15 minutes after the copy is
ready (ADR 0107). A copy of the API 37 image was seen to stay at about
one core whether it was settled or not
(`e2e/slow-seed-settle.test.ts`), so its settle can run to that limit.

A settle's emulator is on the same adb server as the leased ones. With
two emulators on a server, `adb shell` with no `-s` fails with "more
than one device/emulator". An early settle puts a second emulator there
during a lease, also for an agent that is alone on the worker. A phone's
grant already carries `ANDROID_SERIAL`; an emulator's does not.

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

### 3. A settle that starts while the worker is not quiet saves after 5 minutes

A background settle chosen while the quiet rule does not hold saves its
copy at the latest 5 minutes after the copy is ready, idle or not. It
ends with the outcome `cap`, as a settle at 15 minutes does, and its
seed counts as settled. A background settle that starts on a quiet
worker, and every settle `simlock seed` starts, keep the 15 minutes. A
`simlock seed` call that joins a running settle takes that settle's
answer (ADR 0090), so it can get a seed saved after 5 minutes.

### 4. An emulator's grant names its device

The environment of an emulator's lease carries `ANDROID_SERIAL`, the
emulator's address, beside `ANDROID_ADB_SERVER_PORT`, as a phone's does.
A plain `adb` or Gradle's `installDebug` with that environment reaches
the leased emulator and no other. The environment a driver gives for all
its virtual devices at once (`virtualLeaseEnvironment`) names no device,
as before.

## Consequences

- On a busy Android worker, a new seed is settled about 2 to 3 minutes
  after its first lease is granted, instead of never. Leases after that
  copy a settled seed. An image that never goes idle takes 5 minutes, and
  its seed is saved with whatever first-boot work was still left.
- The first lease's device shares the CPU with the settle's device for
  those minutes, and one device slot is taken. A lease that arrives then
  may wait up to the length of a settle, once per new seed: usually 2 to
  3 minutes, at most the copy's boot, 5 minutes and the save.
- `simlock adb shell` with neither the grant's environment nor `-s` fails
  while a settle runs beside the lease, as it does today when another
  lease's emulator is online.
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
- **Keep the 15-minute cap for an early settle.** Rejected: an image that
  never goes idle would hold a slot of a busy worker for a quarter of an
  hour.
- **Only tell agents to pass `-s`.** Rejected: the grant already carries
  what `adb` reads by itself on a phone's lease, and an agent that is
  alone on a worker has no reason to expect a second emulator.
- **A config key to turn the early settle off.** Rejected: nothing yet
  calls for one; `simlock seed` and the existing gates cover the cases
  found.
