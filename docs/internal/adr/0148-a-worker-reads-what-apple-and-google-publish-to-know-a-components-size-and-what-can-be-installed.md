# 0148. A worker reads what Apple and Google publish to know a component's size and what can be installed

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Accepted:** by the maintainer on 2026-12-23
- **Issue:** [#2820](https://github.com/callstackincubator/simlock/issues/2820). Shapes, limits, messages and cases are there, not here.
- **Narrows:** [ADR 0010](0010-components-have-one-owner-in-the-core.md) §2
  (the driver states the disk an install needs as a fixed estimate) and its
  rejected alternative "Reserve disk by the real size". §3 stands: an install
  that does not fit beside the running ones is refused.
- **Relates to:** ADR 0130 (Accepted — not yet implemented, PR #2695). It says
  iOS is unchanged because "Xcode has no such list". Apple publishes one. What
  0130 decides about Android refusals and installs stands.

## Context

Before an install a worker checks free disk space against a fixed number: 8 GiB
for any iOS runtime, 2 GiB for any Android image. Measured on 2026-12-23:

| Component | Reserved | Real size |
| --- | --- | --- |
| iOS 18.5 | 8 GiB | 8.2 GiB |
| iOS 26.5, the larger of its two downloads | 8 GiB | 9.9 GiB |
| Android 36, `google_apis`, arm64 | 2 GiB | 4.3 GiB, and 1.7 GiB for its archive |
| Android 33, `google_apis`, arm64 | 2 GiB | 8.2 GiB, and 1.6 GiB for its archive |

So an install can fill the disk it was checked against. Two more things add to
it. No room is kept for the devices that come after. And the reservation that
should stop an iOS and an Android install from filling one disk together is kept
per folder, and the two platforms name different folders.

ADR 0010 rejected the real size because neither installer reports it before the
download starts. That is still true of the installers. Both vendors publish it.

Setup (#2820) also has to offer versions to pick, several at a time, and say
whether they fit. Nothing in Simlock can list what may be installed.

What the vendors publish, tried read-only on macOS 26.6.1 with Xcode 27.2:

- **Apple** publishes a property list of every simulator runtime, with version,
  build, size in bytes, and the Xcode and macOS versions it needs. Xcode's own
  `DVTFoundation` holds the same address. It is not documented. It was read in
  one second, and the sizes of the runtimes installed there
  were within 0.05 GiB. A reader given 16 good, bad and odd answers used only
  valid rows or gave up within its limits. A listed row is not always
  downloadable. On 2026-12-24, on macOS 27.0.1 and Apple silicon, `xcodebuild`
  of Xcode 27.3 refused iOS 18.0, 18.3.1, 18.4, 18.5 and 18.6 (27.1 refused 18.4
  and 18.5) and began every one of 11 versions from 26.0 to 27.3. The refused
  rows are those that name no architecture, so from Xcode 27 on such a row is
  not offered. Older Xcodes are untested and still get those rows; an install
  that Xcode refuses says so and how to add the version by hand.
  iOS 26.x has two images. Apple's documentation says that Xcode downloads the
  universal one for Rosetta run destinations and else the one for Apple silicon,
  so the larger is counted: 26.5 is listed with 9.9 GiB and took 7.9 on that Mac.
- **Google** publishes one list per image tag, with each archive's size and
  licence. The size on disk is not in it, but the end of the archive holds it. About
  70 KB per image, read by range, gave the size on disk of four installed
  images within 0.01 GiB.

## Decision

1. **The driver knows its components' sizes, and nobody else reads the
   vendors.** A driver answers what an install of a component needs, and which
   components it could install. The installer, and through it `component
   install`, a lease's download and a gateway's install, uses that one answer.
   So does setup.
2. **A size is known or it is an estimate, and the answer says which.** When the
   list cannot be read, a driver answers an estimate no smaller than the largest
   component it is known to install. A failed read never stops an install that
   fits the estimate, and never lets one through without a check.
3. **The published lists say what to show and how much it needs. They do not
   decide whether an install works.** `xcodebuild` and `sdkmanager` do. A version
   that is not in a list may still be installed by name, and one that is may
   still be refused. Whether a lease or a refusal may count on an Android image
   stays with `sdkmanager --list`, as ADR 0130 says.
4. **A worker contacts the vendors only when somebody asks** for the list or an
   install starts: never at start, on a timer, or under `downloads.policy: never`.
   A request carries nothing about the machine or its user. It goes to one fixed
   `https` address per vendor, follows no redirect, and has a limit on its time
   and its length. Every row is a claim: one that is not exactly as expected is
   left out.
5. **An install leaves room.** It starts only if the disk keeps
   `diskPressure.freeBytesThreshold` free afterwards, the point below which
   Simlock already deletes idle devices early.
6. **Space is reserved per disk.** Installs on one disk count each other,
   whatever their platform or folder, and what one has already written is not
   counted twice. A Redroid image keeps no footprint, as ADR 0102 says.

```mermaid
flowchart LR
  A[component install] --> I[installer]
  L[a lease's download] --> I
  G[a gateway's install] --> I
  I -->|needs how much?| D[driver]
  S[setup, component list --available] -->|what, how big?| D
  D --> P[port: read a published list]
  P --> X[(Apple's list)]
  P --> Y[(Google's lists and archives)]
  I -->|reserve on this disk| R[disk space guard]
```

## Consequences

- An install that starts today with 8 GiB free is refused: it needs about 18.
  An operator with a small disk lowers `diskPressure.freeBytesThreshold`.
- A worker behind a proxy that Node does not use, or with no network, has
  estimates and no list. Its installs work as far as the tools can.
- Apple can move or change its list. Then iOS falls back to the estimate and to
  offering the newest version. A release fixes the address.
- The archive's own size is reserved beside the unpacked size on Android until
  a real install shows whether both are on the disk at once.
- Reading a list is not a download that needs consent under safety rule 4: it
  installs nothing, is under 1 MB, and follows a request to list or to install.

## Alternatives

- **Let an install wait for the one it does not fit beside.** A finished install
  keeps its space, so the wait nearly always ends in the same refusal, later.
- **Larger fixed numbers.** Android images run from 2.6 to 8.2 GiB, so one
  number refuses small images or lets large ones through. Kept as the fallback.
- **A table in each release.** Out of date at the next vendor release, and it
  would offer what Apple has withdrawn.
- **Read the size from the tool's own output.** `xcodebuild` prints a total only
  once the download runs, and `sdkmanager` never does.
- **Let setup read the lists.** The installer would keep its wrong numbers, and
  two places would judge one question.
