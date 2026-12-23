# 0136. A physical iPhone CoreDevice cannot serve streams over USB, through CoreMediaIO

- **Status:** Accepted
- **Date:** 2026-12-22
- **Issue:** [#2478](https://github.com/callstackincubator/simlock/issues/2478), from request [#2029](https://github.com/callstackincubator/simlock/issues/2029)
- **Narrows:** [ADR 0031](0031-a-physical-iphone-streams-through-coredevice-behind-a-screen-source-seam.md) §1 (the only source), §3 (CoreMediaIO as a replacement inside `simlock-device-capture`) and its alternative "QuickTime's CoreMediaIO path now".

## Context

ADR 0031 streams a physical iPhone through CoreDevice, which needs iOS 27 on
the iPhone and Xcode 27 on the worker. Every other enrolled iPhone answers
503. It rejected CoreMediaIO, the public path QuickTime uses, for two reasons:
no sustained frames were seen, and the process needs the Camera permission.

Measured on 2026-12-22, macOS 26.6.1, Xcode 27.2, an iPhone 8 on iOS 16.7.14:

- 750×1334 pictures at the 30 fps asked for, through simlock's own encoder.
- Two captures of the iPhone ran side by side; the second had its first frame
  in 0.35 s. A capture stopped in under 50 ms.
- A program that re-launches itself with the "disclaim" attribute is its own
  responsible process, and macOS gave the permission to it and not to its
  parent. Its stream ran from a launchd job too.
- macOS starts its helper, `iOSScreenCaptureAssistant`, at most once every 10 s.
  A process gives up on it after 5 s, and its abandoned request uses up the
  next start. Retrying every 10 s then failed for ever, each start answering the
  request before. About one start in four connected to the iPhone and never
  switched it to its screen mode; the next start did.
- macOS records the permission against the whole file's signature. The linker
  signs only the arm64 slice of a universal program, and the permission was
  then forgotten after every run. Signed ad hoc, macOS stores a hash, and a
  changed program is asked again; signed with a certificate it stores the
  certificate and the identifier, and a changed program kept the permission.

## Decision

### 1. One router, two sources, one interface

The iOS driver opens a physical iPhone's screen through an ordered list of
sources with one interface: a reason it cannot serve this iPhone, or a feed.
CoreDevice is first, USB second. USB is used only when CoreDevice cannot serve
the iPhone: it runs iOS below 27, the CoreDevice program is not on this Mac, or
that program exits 69 (CoreDevice below 642) before it wrote a byte. Any other
failure is shown to the viewer and never retried on USB, so a CoreDevice break
is not hidden.

```mermaid
flowchart TD
  V[Viewer opens an iPhone's screen] --> C{CoreDevice program here, and iOS 27+ or unreadable?}
  C -- yes --> D[simlock-device-capture]
  D -- exit 69 before a frame --> U
  C -- no --> U{USB program here, and the iPhone's name read?}
  U -- yes --> P[simlock-usb-capture]
  U -- no --> R[503 with each source's reason]
  D --> S[same frames, same stream]
  P --> S
```

### 2. USB is a third program

`simlock-usb-capture` is a `ScreenSource` over the shared library, like the
other two. It links public frameworks only, so it builds with any Xcode and
for Intel. Inside `simlock-device-capture` it would be missing on the very Macs
it is for.

### 3. The program holds its own Camera permission

It re-launches itself in place with `responsibility_spawnattrs_setdisclaim`, a
private libSystem call looked up at run time. Without it the permission is the
parent's: a terminal's, or `node`'s under launchd. The daemon never asks for the
permission: a person at the Mac runs `simlock device allow-camera`, and `doctor`
warns while a cabled iPhone needs it. The build signs the finished file whole,
with the certificate `SIMLOCK_CODESIGN_IDENTITY` names, or ad hoc. The release
workflow signs with a Developer ID, and fails without its secrets since
[ADR 0138](0138-a-macos-service-runs-a-signed-simlock-launcher-that-starts-the-installed-node.md).

### 4. It takes turns with every other USB capture on the Mac

It holds agent-device's host-wide start lock from its search until its first
picture. It asks macOS only when launchd says no request waits, and either the
helper runs or 10 s have passed since its last start, kept as the lock file's
modification time. It asks again on the same terms while no screen shows, within
the stream's start bound. launchd's state comes from the text of `launchctl
print`; if that text changes, time alone decides.

### 5. An iPhone is found by its name

macOS gives a USB screen the iPhone's name and no UDID. Two iPhones with one
name are refused, never guessed at. The driver refuses from the names `devicectl`
reads, before anything starts, and gives the program the UDIDs of the phones it
read a name of. An iPhone's USB serial number is its UDID, so the program knows
which phones are plugged in while it searches. macOS lists screens one by one, so
once a phone that is not among those UDIDs was on USB, the program waits for every
phone to show before it trusts a name. It never does without the wanted iPhone.

## Consequences

- An iPhone that streams today does not change and needs no permission.
- Not measured: a leased iPhone on iOS 17 to 26, a cable pulled mid-stream, and
  two iPhones at once. An iPhone 8 cannot be enrolled.
- A stream reopened soon after a short one can take 10 s longer.
- If Apple removes the private call, USB streams under launchd stop with a
  reason; CoreDevice streams go on.
- Until releases carry a Developer ID, someone at the Mac allows the permission
  again after an update that changed the program.

## Alternatives considered

- **USB for every iPhone.** Rejected: every worker would need the permission.
- **A signed `.app` started by LaunchServices.** Rejected: more packaging, a
  slower start, and no direct stdin and stdout.
- **Giving the permission to the parent.** Rejected: `node` would pass the
  Camera to every script on the Mac.
- **Remembering which source id belongs to which UDID**, to tell two iPhones of
  one name apart. Left out: renaming one costs less than the stored state.
