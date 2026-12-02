# 0102. An Android worker may run several device backends, and Redroid is one

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-02
- **Feature:** [#2041](https://github.com/callstackincubator/simlock/issues/2041) (no request). The config shapes, messages, labels, ports and stored columns are in the feature's design tables.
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

Today one driver serves a platform, and core reaches it by platform in
about forty places: leases, phones, seeds, baselines, components, doctor
and the health monitor. A device record names its platform but not what
made it. The drafts of #1497 to #1500 added backends but allowed one per
platform, so a worker that chose another backend lost its emulators and
its USB phones.

```mermaid
flowchart LR
  subgraph Before
    R1[core: android] --> C1[Android driver: emulators + phones]
  end
  subgraph After
    R2[core: android, spec names a backend] --> P[Android platform driver]
    P --> H[adb server + phones]
    P --> E2[avd backend]
    P --> D2[redroid backend]
  end
```

## Decision

### 1. The platform driver holds its backends

A backend is one way to make a platform's virtual devices on a worker:
`avd` (the SDK emulator) or `redroid` on Android. Core keeps one driver per platform. The
Android driver becomes a platform driver that holds simlock's adb server,
the phones, and the backends the operator lists, and sends each virtual
device's work to its backend. A backend has a light definition (its id and
config keys, read by the daemon and the CLI) and its code inside the
driver. Core and leasing know a backend only as an id on a spec, a record,
a component and a catalog, never by name. Adding a backend touches its own
folder and one line in each list.

### 2. Phones belong to the platform

Phones are served whenever adb is found, whatever backends are listed or
running. A worker with only `adb` serves phones and Redroid.

### 3. A device record names its backend

A virtual Android device record and a baseline carry the id of the backend
that made them, and devices of two backends never share a pool. An Android
virtual record written before this change belongs to `avd`. iOS has
one way to make devices and carries no backend id.

### 4. The operator lists the backends in order

`android.virtualDevices` takes `true`, `false` or a list of backend ids.
`true` means `["avd"]`, which keeps today's behaviour; `false` still
means phones only. The order of the list is the routing order. The
emulator's own settings keep their keys (`android.emulator.*`).

A backend taken off the list while device records name it is drained: it
is loaded for cleanup only, makes no new devices and is not advertised.
Its free devices are deleted at start, as for a platform whose virtual
devices are off, and its leased ones when their lease ends. It is loaded
only while a record names it.

### 5. A lease picks a backend through tags and order

A running backend's id is a tag that each of its devices carries. A lease
that requires `redroid` or `avd` gets only that backend. A lease that
names neither tries the backends in order: the first that can make it with
what is installed takes it, else the first that could after a download. A
backend that is not running is not advertised, so a lease that requires it
is refused at once. The contract gains no new lease field, and the gateway
routes on the tags it already routes on, rereading a worker's catalog when
one of its backends starts or stops. A tag an operator configured with a
backend's id still loads and names that backend; doctor warns when the
worker does not run it.

### 6. One adb server for every Android backend

Every Android backend connects its devices to simlock's own adb server, and
the server is kept at stop while any of them is connected. agent-device and
`device.exec` receive one adb server port per worker, so a second server
would hide one backend's devices from them.

### 7. Redroid: the upstream image, the `docker` CLI, a fixed port

- simlock pulls `redroid/redroid` images at run time, on the first lease
  that needs one, as a component like an emulator system image. It never
  builds, ships or mirrors an image and never bundles kernel modules. The
  images hold GPL parts and Google's proprietary `libndk_translation`, so
  redistribution would carry obligations simlock cannot meet.
- A Redroid device's `--os` is the API level, as on every Android device.
- simlock talks to any Docker-compatible engine through the `docker` CLI,
  with an optional context or host. Colima is a Docker context. The
  operator installs the engine and makes binder available in its kernel;
  doctor reports what is missing. A backend whose engine does not answer
  at start, or stops answering later, is not running and is retried every
  30 s; its leased devices are unreadable meanwhile, and their leases run
  to their TTL.
- A container runs `--privileged`, carries simlock's labels and keeps
  `/data` inside itself. Ownership is the label, never the name.
- simlock gives each device a fixed loopback port when it creates it, and
  every start reuses it, so a device keeps one adb serial for its life.
- `--model` takes simlock's shipped Android profiles for screen size and
  density.
- No baselines on Redroid in v1.

## Consequences

- A contract change: `android.virtualDevices` widens, the catalog reports
  backend tags, and device records and device views gain a backend; events
  keep their shape and two driver events are added.
- A worker user who can run privileged containers is root on the
  container host (the Colima VM, or the Linux host). The docs say so.
- Docker Desktop and OrbStack cannot run Redroid: their kernels lack
  binder or other features it needs. Windows needs a custom WSL kernel and
  is not a v1 host.
- An ADC backend can return later as another backend on the same seam.
- A platform driver must report a backend it could not read apart from one
  whose devices are gone, so a stopped engine never ends a lease.

## Alternatives considered

- **One backend per platform** (drafts #1497 to #1500). Simpler routing,
  but a worker that runs Redroid loses its emulators and USB phones.
  Rejected by the maintainer.
- **One driver per backend in core.** Core would look each device's driver
  up by backend; every lookup by platform (phones, seeds, baselines,
  components, doctor, the health monitor) would have to choose a backend.
  Rejected for the number of places that would change and the backend
  names it would bring into core.
- **A new `android.backends` key beside `virtualDevices`.** Two keys that
  must agree; `false` plus a list has no clear meaning. Rejected by the
  maintainer.
- **A `backend` field on the lease request.** The same effect as a tag,
  but a new field on every transport and in gateway routing. Rejected,
  because tags already route.
- **simlock creates and manages the Colima VM.** Smoother first start, but
  simlock would own a VM's lifecycle, upgrades and failures. Rejected by
  the maintainer.
- **Docker chooses the port.** It changes on every start, so a device
  recovered under a lease answers at a serial its holder does not know.
  Rejected by the maintainer.
- **Ship or mirror our own Redroid images.** Rejected for the licence
  obligations in §7.
