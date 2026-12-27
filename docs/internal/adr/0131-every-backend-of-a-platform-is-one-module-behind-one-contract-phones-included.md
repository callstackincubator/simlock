# 0131. Every backend of a platform is one module behind one contract, phones included

- **Status:** Accepted
- **Date:** 2026-12-21
- **Issue:** [#2700](https://github.com/callstackincubator/simlock/issues/2700). The contract's shapes, the stored columns and the messages are in the feature's design tables.
- **Narrows:** [ADR 0102](0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md)
  §1 (the seam becomes the same on both platforms, and the emulator is a
  module like Redroid), §2 (phones are a backend's, not the platform's;
  they are still served whatever virtual backends run), §3 (iOS
  devices, and phones, carry a backend id), §4 (the default backend is
  loaded whether or not a record names it) and §5 (only the id of a
  backend that makes virtual devices is a tag).
- **Narrows:** [ADR 0084](0084-a-worker-may-serve-a-platforms-enrolled-phones-only.md)
  §1 (`ios.virtualDevices` also takes a list).
- **Narrows:** [ADR 0022](0022-a-physical-device-is-a-second-device-type-the-core-knows.md)
  §5 (a driver routes on the device's backend, not on `physical`). The
  core still tells the two device types apart.

## Context

ADR 0102 let an Android worker run several backends and set the goal that
adding one touches its own folder and one line in each list. Redroid was
the first test of it:

- The emulator was never moved out. The `avd` backend is the Android
  driver object itself, with the phones and the adb server in it.
- The Android platform driver names Redroid to route images, start it,
  store its data and check its prerequisites.
- The daemon and the gateway name `redroid`. The daemon, the core and
  leasing name `avd`.
- About 40% of the code that added Redroid is outside its folder (#2365,
  #2372).
- The driver contract tests do not run against Redroid.

iOS has no backends: one class serves simulators and iPhones. x86Sim
(#2429) would add a second way to make iOS simulators, and its first design
repeated the pattern above.

```mermaid
flowchart LR
  subgraph Before
    C1[core] --> A1["Android driver<br/>emulator + phones,<br/>names redroid"]
    A1 --> R1[redroid]
    C1 --> I1["iOS driver<br/>simulators + iPhones"]
  end
  subgraph After
    C2[core] --> A2[Android driver]
    A2 --> B2[avd · redroid · adb]
    C2 --> I2[iOS driver]
    I2 --> B3["simctl · devicectl<br/>x86sim later"]
  end
```

## Decision

### 1. A driver is a platform; a backend is one way to serve its devices

The core keeps one driver per platform. A driver routes each call to the
backend of the device or the request, merges what its backends list, and
owns only what several of its backends share. It holds no code for a
particular backend and never compares a backend's id with a name.

| Driver | Backend | Serves |
| --- | --- | --- |
| iOS | `simctl` | simulators, in Xcode's CoreSimulator |
| iOS | `devicectl` | enrolled iPhones and iPads |
| Android | `avd` | SDK emulators |
| Android | `redroid` | Redroid containers |
| Android | `adb` | enrolled phones and tablets |

### 2. A backend has a virtual part, a physical part or both

What both kinds of device need (passthrough, screen, input, tunnels, the
lease environment, prerequisites) sits on the backend itself. Making,
booting, deleting and copying a device sit on its virtual part. Finding,
inspecting and cleaning an enrolled one sit on its physical part. Having a
part is the declaration. There is no flag beside it, which could disagree
with the methods, and no backend answers for a kind it does not serve.

### 3. A backend is one folder, and it brings everything of its own

A backend is `src/drivers/<platform>/backends/<backend>/`, entered through
its index, and nothing else is in `backends/`. It brings its config keys, its start and stop, the table of its
devices' data, its prerequisites, and the components it owns and how their
ids are recognised. A light definition file holds what is read without
loading the backend's code, or while the backend is not running. Where it
repeats something the backend's parts say, the contract suite holds the two
equal.

Where a file goes has one test. Code that would be useless without one
backend is in that backend's folder. Code that several backends use is the
driver's, in `src/drivers/<platform>/` beside `backends/`, as Android's
screen, input and device profiles are.

It receives what it needs from its driver as named services, such as a
process runner or the shared adb server. It never receives the driver, and
never imports another backend.

Adding a backend touches its folder and the registration lists. Code
outside the folder changes only when the contract cannot express what the
backend does. Then the contract grows, and no caller gets a special case.

### 4. One default per platform, declared and not assumed

Where nothing names a backend for a virtual device (a record from before
backends, a seed request), the platform's declared default answers: `avd`
on Android, `simctl` on iOS. A phone's record from before backends gets the
platform's physical backend: `adb` on Android, `devicectl` on iOS. The core, leasing, the daemon and the gateway read that
declaration and hold no backend's name.

The default backend is always loaded. Where the operator does not list it,
it is loaded as drained: it makes no device and has no tag, but its
components, its warnings and the cleanup of what it made still work.
Where it is listed and cannot start, its components and warnings still work.

An iOS simulator's backend id is shown and matched as an Android one's is:
in its record, in the catalog's tags and by `--requires simctl`.

### 5. Phones do not depend on the virtual backends

`android.virtualDevices` and `ios.virtualDevices` list virtual backends
only. `true` still means the default backend and `false` still means
phones only; iOS takes a list for the first time. A backend with only a
physical part is always on: it is never listed, ordered or drained, and a
virtual backend that cannot start does not stop it. What the platform
needs as a whole still refuses the whole platform, phones included, as it
does today: a device root that is not Simlock's, an iOS sandbox that
cannot run, an adb server that cannot start.

A phone's record shows its backend id, but the id is no tag: a phone is
asked for with `--physical` and the tags its operator gave it or its
worker. The backend id alone never makes `--requires adb` match a phone.

### 6. Shared parts belong to the driver

The private adb server serves `avd` and `redroid`, so the Android driver
owns it and lends it to both. Phones use the host's default adb server, as
ADR 0022 §5 says, through the `adb` backend.

### 7. The boundary is tested

One contract suite runs against every registered backend, on the parts it
has. A lint rule fails an import between two backends, and an import of a
backend's inside from anywhere else. A repository test fails a backend's
id named in code outside its folder and the registration lists.

## Consequences

- Behaviour stays the same for operators and lease holders, with four
  exceptions the feature lists: the backend ids become visible,
  `ios.virtualDevices` also takes a list, doctor also finds emulators left
  on a worker that no longer lists `avd`, and doctor says when Android's
  devices could not be listed.
- iOS and phone records gain a backend id when they are read. Their stored
  rows leave it out, as 0.12.0 does, so that version can still read them.
- The contract and its shared tests come first. Android and iOS then move
  in parallel, phones first on each: the phone parts are small, and moving
  them leaves only one kind of device in the class that remains.
- The emulator's extraction is the largest step: about 5,500 lines that
  today share one class with the phones and the adb server. It is the last
  one on Android, when `adb` and `redroid` already fit the contract.
- x86Sim (#2429) becomes a backend of the iOS driver, with no physical
  part. Its design is revised after `simctl` is a backend.
- A third platform is not made easier: the platform names are still a
  closed list in the core, the contract, the gateway and the console.

## Alternatives considered

- **Phones stay in the driver** (ADR 0102 §2). Every driver would keep one
  built-in way to serve devices beside its backends, and an x86Sim worker
  would have to stub the phone verbs it cannot serve.
- **A backend says which kinds it supports with a flag.** The flag and the
  methods can disagree, and every method becomes optional.
- **One driver per backend in the core.** Rejected in ADR 0102 for the
  number of lookups that would have to choose a backend. That still holds.
- **Backend folders directly under the platform's**, as `redroid/` is
  today. They would sit among the shared folders, so neither a reader nor
  a check could tell which folders are backends.
- **Clean up Android only.** x86Sim would then be a second iOS driver,
  with its special cases in the core, leasing and the gateway.
