# 0107. A seed settle waits for signals, not fixed times

- **Status:** Accepted
- **Date:** 2026-12-07
- **Issue:** none; approved by the maintainer with the change that implements it (branch `fix/slow-lease-settle`)
- **Narrows:** [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §2 (a settle starts when no boot or creation "ended in the last few
  minutes") and §3 (a copy is idle when its own processes are idle), and
  its Context and Consequences figure of about 6 minutes.

## Context

After a cold lease the background settle of ADR 0090 took 8 to 10 minutes
to finish, and almost all of it was fixed waiting. Measured on real
devices on one Mac, one run each:

- The quiet rule waited 5 minutes from the last boot, although the leased
  device was deleted 4 s after its release and the host was idle.
- iOS 27.2: the copy's tree ran at about 8 cores until 110 s after ready,
  then at 0.01 to 0.05 cores. The idle rule (a 120 s window, no sooner
  than 180 s after ready) waited to about 230 s. The set of running
  launchd jobs grew until 90 s after ready, then gained nothing until
  256 s.
- Android 35: under the bar from 10 s after ready; the 180 s floor was the
  whole settle.
- Android 36.1 (Play Store): 3.7 cores for 40 s, a lull under the bar from
  40 to 70 s, a second wave to 90 s, then quiet. JobScheduler ran a job
  from 0 to 80 s, through the lull, one more at 90 s, then none until
  188 s.

The fixed times are replaced by signals the device gives. The 15-minute
cap after ready stays.

## Decision

### 1. A background settle starts a minute after the last lease activity, and 5 minutes after a boot only while that device exists

On top of ADR 0090 §2's other gates (no settle running, memory pressure
`none`, free disk, a failed seed's delay, a candidate), a background
settle starts only when:

- no creation, boot or rewarm reservation is under way;
- at least 60 s have passed since the last lease activity: the later of
  the moment boot activity last dropped to zero and the moment a virtual
  device last left the registry;
- no virtual device exists that the settler saw boot less than 5 minutes
  ago. A device already present when the daemon started is not counted.

So a lease released and deleted at once lets a settle start 60 s after the
device is gone, and a lease that is held holds it 5 minutes after its boot,
as before. A settle's own copy is not a registry device and holds the next
settle only through the 60 s. The settler arms its next check for the
earliest moment this rule can pass, and a device that leaves wakes a
check at once. `simlock seed` still skips this rule (ADR 0090 §4).

### 2. An iOS copy is idle when its launchd starts nothing new and its tree is quiet

Both hold:

- the copy's running launchd jobs (`launchctl list` in the copy, about
  every 5 s) have gained no label never seen before for 30 s, counted from
  the first successful listing. A listing's own one-shot job is ignored; a
  job that stops and starts again is not new; a failed listing, or one
  that names no running job, is no listing;
- the copy's process tree used under 0.15 cores over the last 30 s.

### 3. An Android copy is idle when JobScheduler runs nothing, its tree is quiet and it has a network

All hold:

- the copy has a default network (unchanged);
- JobScheduler's `Active jobs:` section, read about every 5 s, has shown
  no running job for 30 s. Its two known forms are a `Slot #` line naming
  a job and `N/A`; anything else, and a failed read, counts as a job
  running, so the cap ends the wait;
- the emulator's process tree used under 0.35 cores over the last 30 s.

The CPU window is 30 s on both platforms, and the wait has no floor after
ready.

## Consequences

- A settle after a lease released at once starts about a minute after the
  device is deleted instead of 5 minutes after its boot. From the runs
  above, a copy is expected to be idle about 2 minutes (iOS 27.2), 30 to
  40 s (Android 35) and 2 minutes (Android 36.1) after ready, instead of 3
  to 4.
- A host whose leases come and go faster than a minute apart still never
  settles in the background (ADR 0090's Consequence stands).
- Each settle runs a `launchctl list` or a `dumpsys jobscheduler` in its
  copy about every 5 s.
- A launchd job that starts for the first time more than 30 s after the
  last one, or a job scheduled after a quiet 30 s, runs in every copy of
  the seed. That is the work the old 180 s floor caught by waiting.

## Alternatives considered

- **Shorter fixed times.** Rejected: each image settles on its own
  schedule; a time short enough for Android 35 saves Android 36.1 in its
  lull.
- **CPU alone, with a shorter window.** Rejected: Android 36.1's lull is
  under the bar for 30 s while JobScheduler still runs a job.
- **Count the time since the last boot, as before.** Rejected: a device
  deleted seconds after its release leaves nothing running to wait for.
