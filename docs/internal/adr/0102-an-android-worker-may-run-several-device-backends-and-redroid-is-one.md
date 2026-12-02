# 0102. An Android worker may run several device backends, and Redroid is one

- **Status:** Proposed
- **Date:** 2026-12-02
- **Feature:** [#2041](https://github.com/callstackincubator/simlock/issues/2041) (no request). The config shapes, messages, labels and stored columns are in the feature's design tables.
- **Narrows:** [ADR 0084](0084-a-worker-may-serve-a-platforms-enrolled-phones-only.md) §1
  (`android.virtualDevices` is a boolean) and [ADR 0092](0092-an-enrolled-device-and-a-platforms-virtual-devices-carry-tags-a-lease-may-require.md) §2
  ("every virtual device of one platform has the same tags").
- **Supersedes:** the draft ADR 0072 of closed PR #1497, which was never accepted.

## Context

A worker makes one kind of virtual Android device: an SDK emulator. An
emulator needs the Android SDK, several GB of RAM and a slow cold boot.
Redroid runs Android userspace in a Linux container on the host kernel. It
boots in seconds, uses about 1 GB, and is enough for most agent work:
install an app, drive the UI, read logs. It lacks Play services, a camera
and the emulator console.

Today one driver serves a platform. `DriverCatalog` maps a platform to one
driver, startup discovery creates one Android driver, and a device record
names its platform but not what made it. The drafts of #1497 to #1500
added backends but allowed one per platform, so a worker that chose
another backend lost its emulators and its USB phones.

```mermaid
flowchart LR
  subgraph Before
    R1[lease android] --> C1[one Android driver] --> E1[emulators + phones]
  end
  subgraph After
    R2[lease android] --> P[pick backend: requires, then order]
    P --> E2[emulator backend: emulators + phones]
    P --> D2[redroid backend: containers]
    E2 --> A[simlock's adb server]
    D2 --> A
  end
```

## Decision

### 1. A platform may run several backends at once

A backend is one way to supply a platform's virtual devices on a worker:
`emulator` or `redroid` on Android. A worker may run several at once, beside
its phones. Each backend is fully contained: a light definition (its id and
config keys, read by the daemon and the CLI) and a heavy module (the driver
code, loaded only by the daemon). Adding a backend touches its own folder
and one registry line, never core or leasing.

### 2. A device record names its backend

A device record and a baseline carry the id of the backend that made them.
Every driver verb on a device goes to that backend. A record written before
this change belongs to `emulator`.

### 3. The operator lists the backends in order

`android.virtualDevices` takes `true`, `false` or a list of backend ids.
`true` means `["emulator"]`, which keeps today's behaviour; `false` still
means phones only. The order of the list is the routing order.

### 4. A lease picks a backend through tags

A backend's id is a tag that each of its devices carries. A lease that
requires `redroid` or `emulator` gets only that backend. A lease that names
neither gets the first backend in the operator's order that can make the
model and OS it asks for. The contract gains no new lease field, and the
gateway routes on the tags it already routes on.

### 5. One adb server for every Android backend

Every Android backend connects its devices to simlock's own adb server.
agent-device and `device.exec` receive one adb server port per worker, so a
second server would hide one backend's devices from them.

### 6. Redroid: simlock pulls the upstream image and drives the `docker` CLI

- simlock pulls `redroid/redroid` images at run time, on the first lease
  that needs one, as a component like an emulator system image. It never
  builds, ships or mirrors an image and never bundles kernel modules. The
  images hold GPL parts and Google's proprietary `libndk_translation`, so
  redistribution would carry obligations simlock cannot meet.
- simlock talks to any Docker-compatible engine through the `docker` CLI,
  with an optional context or host. Colima is a Docker context. The
  operator installs the engine and makes binder available in its kernel;
  doctor reports what is missing.
- A container runs `--privileged`, publishes adb on loopback only, and
  carries simlock's labels. Ownership is the label, never the name.
- `--model` takes simlock's shipped Android profiles for screen size and
  density.
- No baselines and no warm pool on Redroid in v1.

## Consequences

- A contract change: `android.virtualDevices` widens, the catalog reports
  backend tags, and device records and device views gain a backend; events keep their shape.
- A worker user who can run privileged containers is root on the
  container host (the Colima VM, or the Linux host). The docs say so.
- Docker Desktop and OrbStack cannot run Redroid: their kernels lack
  binder or other features it needs. Windows needs a custom WSL kernel and
  is not a v1 host.
- An ADC backend can return later as another backend on the same seam.
- Phones stay in the emulator backend for now; a separate phones backend
  is possible later.

## Alternatives considered

- **One backend per platform** (drafts #1497 to #1500). Simpler routing,
  but a worker that runs Redroid loses its emulators and USB phones.
  Rejected by the maintainer.
- **A new `android.backends` key beside `virtualDevices`.** Two keys that
  must agree; `false` plus a list has no clear meaning. Rejected by the
  maintainer.
- **A `backend` field on the lease request.** The same effect as a tag,
  but a new field on every transport and in gateway routing. Rejected,
  because tags already route.
- **simlock creates and manages the Colima VM.** Smoother first start, but
  simlock would own a VM's lifecycle, upgrades and failures. Rejected by
  the maintainer.
- **Ship or mirror our own Redroid images.** Rejected for the licence
  obligations in §6.
