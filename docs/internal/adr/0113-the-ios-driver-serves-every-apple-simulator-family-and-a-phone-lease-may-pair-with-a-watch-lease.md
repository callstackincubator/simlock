# 0113. The iOS driver serves every Apple simulator family, and a phone lease may pair with a watch lease

- **Status:** Proposed
- **Date:** 2026-12-09
- **Issue:** [#2255](https://github.com/callstackincubator/simlock/issues/2255) (request [#2194](https://github.com/callstackincubator/simlock/issues/2194))
- **Narrows:** [ADR 0085](0085-an-ios-simulator-takes-keys-on-every-runtime-and-the-app-switcher-and-lock.md)
  Decision 3 (`home` launches SpringBoard, `back` is dropped, and the
  helper never presses Home alone): on a TV `home` launches the TV's home
  app and `back` is the remote's Menu button; on a watch `home` is one
  Home (Crown) press the helper sends, since the watch's home app ignores
  a launch.
- **Depends on:** [ADR 0015](0015-a-lease-request-is-a-set-of-constraints.md)
  (classes, and a model's class read from the catalog), [ADR
  0007](0007-a-lease-request-chooses-the-device-mode.md) §4 (a slim
  request a driver cannot slim fits full devices), and ADR 0114 of
  [#2256](https://github.com/callstackincubator/simlock/issues/2256)
  (PR [#2258](https://github.com/callstackincubator/simlock/pull/2258): a
  component is named by platform, class and version).

## Context

The `watch`, `tv` and `vision` classes exist (ADR 0015 §1), the iOS
catalog classes Apple Watch, Apple TV and Apple Vision device types into
them, and the iOS driver has a default model list for each. No such lease
can be served: the driver drops every runtime whose name does not start
with "iOS", downloads only `-downloadPlatform iOS`, and refuses any
version below 16 as "below iOS 16", whatever the family.

Measured on Xcode 27.2 (watchOS 11.0, tvOS 27.2, visionOS 27.2, on an
Apple silicon Mac; the runs are in #2255): each family boots headless in
a device set Simlock owns, `bootstatus -b` and `listapps` end, the first
boot writes the language key and the app database a seed relies on, and
the capture helper streams each screen. `simctl` names each runtime's
family in its `platform` field (`watchOS`, `tvOS`, `xrOS`). Each family
has its own home app. The helper's key path already moves a tvOS focus
(arrows, Enter, Escape); its unused Digital Crown and side-button calls
work on a watch; a tap does nothing on visionOS.

A watch app with an iPhone companion needs the watch paired with an
iPhone simulator (`simctl pair`). The maintainer wants that iPhone to be
a full lease of its own, released on its own, while the watch runs on.
A lease holds one device everywhere today: the records, the grant, the
events and every frontend, and #328 (several devices under one lease) was
closed as not planned.

## Decision

### 1. One driver, four families, the family read from the runtime

The iOS driver keeps every available Apple simulator runtime and records
its family from `simctl`'s `platform` field. A device type pairs only with
runtimes of its own family, which `supportedDeviceTypes` already says, so
a model names its family: a request never names one, and `--os 11` with a
watch model means watchOS 11. The platform stays `ios` on the wire, in
records and in events. Every message that names the OS names the
family's own word (`watchOS 11.0 is not installed`).

Class to family is fixed: `phone` and `tablet` are iOS, `watch` watchOS,
`tv` tvOS, `vision` visionOS. A download fetches the family of the
component's class (ADR 0114) with `xcodebuild -downloadPlatform
<family>`; the iOS 16 download floor binds iOS only. A download that
exits non-zero is judged by what it installed, not by its exit code.

The other families are never slimmed: their service labels are unknown,
so a slim request on them gets `full`, as ADR 0007 §4 already says for a
runtime the driver cannot slim. Rotation stays refused for them.

### 2. Input fits the family

The input buttons gain the remote and the watch's side button, under
names shared with #2256 for a later Android TV and Wear OS feature. On
tvOS the remote buttons are keys the helper already sends; `back` is the
Menu button. On a watch a scroll turns the Digital Crown and
`side_button` presses the side button. `home` is one Crown press on a
watch (its home app ignores `simctl launch`) and launches the home app on
a TV. A visionOS lease takes no input: its input channel answers
unavailable, as a physical iPhone's does, until a later feature makes
pointer and pinch work.

### 3. A phone lease may pair with a watch lease

A lease request may name `pairWith`: a watch lease the same owner holds.
The phone lease is an ordinary lease of one iPhone simulator, granted as
any other, then paired with the watch (`simctl pair <watch> <phone>`)
before the grant, and the grant waits for the pair to connect. No lease
holds two devices: each lease keeps its one device, and the pair is a
link from the phone lease to the watch lease, stored with the phone
lease.

Only an iPhone pairs; a watch pairs with one phone at a time; both
devices live on one worker, so a gateway sends a `pairWith` request to the
watch lease's worker only.

Ending the pair stops the watch (measured: unpairing or deleting the
phone shuts the watch down). So when the phone lease ends first, its
device is unpaired and deleted as every lease end deletes its device,
and the watch is booted again under its own lease, with the notice a
health reboot gives. When the watch lease ends first, the phone lease
runs on, unpaired.

```mermaid
sequenceDiagram
  participant A as agent
  participant L as leasing
  participant D as iOS driver
  A->>L: lease watch
  L-->>A: grant (watch lease W)
  A->>L: lease phone, pairWith W
  L->>L: W held by the same owner, is a watch, not paired
  L->>D: provision and boot an iPhone
  L->>D: pair(watch, phone), wait connected
  L-->>A: grant (phone lease P, pairedWith W)
  A->>L: release P
  L->>D: unpair, delete phone
  L->>D: reboot watch under W
  L-->>A: W: device rebooted notice
```

## Consequences

- An agent leases a watch, a TV or a Vision Pro simulator the way it
  leases an iPhone, by class or model, with download, screen, `simctl`,
  `device.exec` and agent-device.
- A watch app with an iPhone companion is tested with two leases the
  agent holds together, and the agent may close the phone and keep the
  watch.
- A gateway cannot place a `pairWith` request anywhere but the watch's
  worker: a full worker refuses it `NO_CAPACITY` there.
- A Vision lease has a screen and no input until a later feature.
- One protocol bump for `pairWith` and the grant's pair field; the input
  buttons are the live channel's wire, not the contract.
- Wear OS pairing (#2256's later feature) can reuse `pairWith` and the
  button names.

## Alternatives considered

- **A family field on the request.** Redundant: the model fixes it, and
  Android needs none. Rejected.
- **One Simlock device made of a watch and its phone.** One lease, but
  every device verb (screen, input, agent-device) then needs a way to pick
  the simulator, and the phone could not be released alone. Rejected.
- **A lease that holds several devices** (#328). General, but it changes
  the records, the events and every frontend for one use. Rejected.
- **Keep the released phone, shut down, until the watch lease ends.** The
  watch runs on untouched, but a later pairing would reuse a device another
  lease held. Rejected: every lease gets a fresh device.
- **A per-family slim service list.** Unmeasured, and these families boot
  in seconds. Rejected for now.
