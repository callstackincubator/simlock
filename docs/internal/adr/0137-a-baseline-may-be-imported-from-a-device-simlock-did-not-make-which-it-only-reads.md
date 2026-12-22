# 0137. A baseline may be imported from a device Simlock did not make, which it only reads

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-22
- **Issue:** [#2771](https://github.com/callstackincubator/simlock/issues/2771) (Android), [#2474](https://github.com/callstackincubator/simlock/issues/2474) (iOS)
- **Narrows:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md) §4 (a baseline comes from a held lease) and [ADR 0076](0076-an-ios-clone-names-only-its-own-folders-before-its-first-boot.md) §1 (the simulator a source was copied from is deleted), for an imported baseline. ADR 0076 §1's rule that a source never boots stands.

Messages, limits and the measurements live in the two features; this record
holds the decision and why.

## Context

Some state can only be prepared by a person: an app signed in with a passkey
or a second factor. People have it on an AVD or a simulator they made
themselves. ADR 0061 §4 makes a baseline only from a lease, so that state has
to be prepared again inside one.

The original stays after an import. That breaks what kept copies out of it:

- **iOS.** A simulator stores absolute paths to its own folder. Booting a
  plain `simctl clone` wrote into the original's app data (iOS 26.5 and
  27.2). ADR 0076 swaps the original's UDID in each copy, which is enough
  only while the copy sits in the same device set. In Simlock's own set, the
  default, an app of such a copy did not launch.
- **Android.** Android Studio's Quick Boot keeps the last writes in a RAM
  snapshot, so a cold boot can lose them, and resuming an old snapshot
  silently rolls the disk back.

## Decision

```mermaid
flowchart LR
  O["the person's AVD or simulator<br/>(closed)"] -->|clone, read only| C["making source"]
  C --> A["Android: resume or cold boot the clone,<br/>power off, cold boot, save simlock_boot"]
  C --> I["iOS: never boots; paths rewritten<br/>to Simlock's device set"]
  A & I --> B[("ready source = baseline version")]
  B -->|copy per lease, as today| L["lease"]
```

### 1. Import is a second way to make a baseline

An admin names a device on the worker's own machine. The result is the next
version of a baseline and behaves as a saved one from then on: list, lease,
replace, stale and remove do not change.

### 2. The original is only read

Simlock clones it and never boots, changes, marks, renames or deletes it. A
device that is not closed is refused, and one found open after the clone has
its clone dropped. Every later step acts on the clone.

The clone is a complete copy in Simlock's own sources folder, where saved
baselines live. Nothing in it points back at the original, so the person can
go on using, change or delete theirs without affecting the baseline.

### 3. An import that may have lost state is refused, not guessed

It succeeds with the state the person last saw, or fails with the reason and
leaves no baseline version. Where the person can accept a loss, they say so in
the request.

### 4. An iOS import works under both device-set settings

Every UDID of this machine's Xcode set that the clone names joins the source's
lineage. Under `deviceSet: "simlock"` the import also rewrites Xcode's set path
to Simlock's own, once, in the source. The new path is filled with repeated
slashes to the old one's length, because a file must keep its length and a path
with repeated slashes opens the same file. The app database is dropped, since
it compares paths as text, and each copy rebuilds it at its first boot.

## Consequences

- Safety rule 1 holds: everything outside Simlock's roots stays read-only.
- Copies share the person's signed-in session, as every baseline's do.
- An iOS lease of an import under `deviceSet: "simlock"` boots slower than one
  of a saved baseline.
- A Simlock root whose path is longer than Xcode's set path cannot take an
  import. The default root is shorter for every user.

## Alternatives considered

- **iOS only under `deviceSet: "default"`.** The UDID swap is then enough.
  Rejected: `simlock` is the default setting, so most workers could not import.
- **Swap only the UDID under `simlock`.** Measured: apps did not launch, and
  the copy left a folder in Xcode's set.
- **Pad the app database too.** Measured: apps launched, but got a new vendor
  identifier, which can sign a person out.
- **Boot the original to shut it down cleanly.** Changes a device Simlock does
  not own.
- **Resume or cold boot by trying.** The emulator cold boots when a resume
  fails and says so only in its log, so a wrong guess is a silent loss.
