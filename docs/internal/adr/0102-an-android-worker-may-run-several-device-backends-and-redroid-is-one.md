# 0102. An Android worker may run several device backends, and Redroid is one

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-02
- **Feature:** [#2041](https://github.com/callstackincubator/simlock/issues/2041) (no request). The config shapes, messages, labels, ports and stored columns are in the feature's design tables.
- **Narrows:** [ADR 0084](0084-a-worker-may-serve-a-platforms-enrolled-phones-only.md) §1
  (`android.virtualDevices` is a boolean) and [ADR 0092](0092-an-enrolled-device-and-a-platforms-virtual-devices-carry-tags-a-lease-may-require.md) §2
  ("every virtual device of one platform has the same tags").
- **Narrows:** [ADR 0019](0019-startup-ends-every-lease-whose-device-is-not-running.md) §2
  (a backend, not only a platform, can be unreadable).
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
driver. Core and leasing know a backend only as an opaque id on a spec, a
record, a baseline and a catalog, never by name; the one id they write
themselves is the platform definition's default backend, which the Android
definition sets to `avd`. A component stays a platform and a version (ADR
0010 §1): the driver chooses which backend's image a version means, and
removal errs towards refusing (ADR 0010 §8). Adding a backend touches its
own folder and one line in each list.

### 2. Phones belong to the platform

Phones are served on the conditions they are served today (adb found, the
Android root valid, the adb port free), whatever backends are listed or
running. A worker with only `adb` serves phones and Redroid.

### 3. A device record names its backend

A virtual Android device record and a baseline carry the id of the backend
that made them, and devices of two backends never share a pool. An Android
virtual record written before this change belongs to the platform's default
backend, `avd`. iOS has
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
names neither runs the spec resolver's two attempts of ADR 0078 §2
over the backends in order: first the request as if it named the default
image tag, with downloads off, backend by backend (a backend with no default
tag runs the request as it came, downloads off); if every backend refuses it
as a missing runtime, the request as it came, backend by backend, with the
download it may ask for. The first backend that can make it takes it. A
backend that is not running is not advertised, so a lease that requires it
is refused at once. The contract gains no new lease field, and the gateway
routes on the tags it already routes on, rereading a worker's catalog when
one of its backends starts or stops. A worker tag an
operator configured with a backend's id stays an ordinary worker tag (ADR
0091 §2, ADR 0092 §3): it meets a `requires` for every device of the
worker, whatever backend made it. Doctor warns when the worker does not run
that backend, because a lease that requires the tag then gets a device of
another one.

### 6. One private adb server for every Android virtual backend

Every Android virtual backend connects its devices to simlock's own adb
server on its private port, and the server is kept at stop while any of
them is connected. Phones stay on the default server on 5037 (ADR 0022 §5).
agent-device and `device.exec` receive the port of the server the leased
device is on, so a second private server would hide one backend's devices
from them.

### 7. Redroid: the upstream image, the `docker` CLI, a fixed port

- simlock pulls `redroid/redroid` images at run time, on the first lease
  that needs one, as a component like an emulator system image (a platform and an API level,
ADR 0010 §1). It never
  builds, ships or mirrors an image and never bundles kernel modules. The
  images hold GPL parts and Google's proprietary `libndk_translation`, so
  redistribution would carry obligations simlock cannot meet.
- A Redroid device's `--os` is the API level, as on every Android device.
- simlock talks to any Docker-compatible engine through the `docker` CLI,
  with an optional context or host. Colima is a Docker context. The
  operator installs the engine and makes binder available in its kernel;
  doctor reports what is missing. A backend whose engine does not answer
  at start, or stops answering later, is not running and is retried every
  30 s. It is unreadable meanwhile: its devices follow ADR 0019 §2's row for
  an unreadable platform (their leases end, the devices wait in
  `reclaiming` with no reclaim started), and a driver reports it apart from
  a backend whose devices are gone.
- A container runs `--privileged` and carries simlock's labels, which are
  cosmetic. Its `/data` is a copy of a source (ADR 0061 §1: a data
  directory made by one boot of the image and then stopped) bind-mounted from
  a directory inside the backend's validly marked Simlock root (ADR 0001
  §2). Ownership is that membership, never a label or a name (safety
  rule 8). The engine must be able to mount the root: Colima shares the
  home directory, and doctor reports a root it cannot see.
- simlock gives each device a fixed loopback port when it creates it, and
  every start reuses it, so a device keeps one adb serial for its life.
- `--model` takes simlock's shipped Android profiles for screen size and
  density.
- No baselines on Redroid in v1.

## Consequences

- A contract change: `android.virtualDevices` widens, the catalog reports
  backend tags, and device records and device views gain a backend. Two
  driver events are added, and `device.provisioned`, which publishes the
  record's spec, carries its `backend`; both event catalogs say so.
- A worker user who can run privileged containers is root on the
  container host (the Colima VM, or the Linux host). The docs say so.
- Docker Desktop and OrbStack cannot run Redroid: their kernels lack
  binder or other features it needs. Windows needs a custom WSL kernel and
  is not a v1 host.
- An ADC backend can return later as another backend on the same seam.
- A platform driver must report a backend it could not read apart from one
  whose devices are gone, so ADR 0019 can treat the first as unreadable and
  the second as absent.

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
