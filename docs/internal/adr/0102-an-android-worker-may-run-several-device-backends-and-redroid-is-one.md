# 0102. An Android worker may run several device backends, and Redroid is one

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-02
- **Feature:** [#2041](https://github.com/callstackincubator/simlock/issues/2041) (no request). The config shapes, messages, labels, ports and stored columns are in the feature's design tables.
- **Narrows:** [ADR 0084](0084-a-worker-may-serve-a-platforms-enrolled-phones-only.md) §1
  (`android.virtualDevices` is a boolean) and its Consequences' "needs the
  whole Android SDK" line (`adb` alone starts the driver), and [ADR 0092](0092-an-enrolled-device-and-a-platforms-virtual-devices-carry-tags-a-lease-may-require.md) §2
  ("every virtual device of one platform has the same tags").
- **Narrows:** [ADR 0019](0019-startup-ends-every-lease-whose-device-is-not-running.md) §2
  (for a backend that is not running, on a platform that is itself
  readable, a lease is not ended).
- **Narrows:** [ADR 0001](0001-simlock-owned-device-roots.md) §2, §5 and §6
  (root membership as the proof of ownership, and the listing, orphans and
  reality that rest on it: for a Redroid container the proof is its label)
  and [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md) §1
  and §2 (a device is a copy of a source, and a copy is a folder under
  `<root>/<id>/`: on Redroid the image is the source and there is no folder).
  It is an exception to safety rules 1, 7 and 8, as [ADR 0048](0048-an-ios-worker-may-keep-its-simulators-in-xcodes-device-set.md) §2 is for a
  durable mark, `purge-orphans` included; `docs/internal/agent-rules/safety.md`
  gains the exception when the Redroid backend lands (#2051).
- **Narrows:** [ADR 0010](0010-components-have-one-owner-in-the-core.md) §1, §2, §3 and §8 (a
  component names a backend and an API level, and in-use counts match on
  those; a Redroid image has no disk footprint and no reservation, as it
  lives on the engine's disk), [ADR 0091](0091-an-operator-names-a-workers-tags-and-a-lease-may-require-them.md) §2 and
  [ADR 0092](0092-an-enrolled-device-and-a-platforms-virtual-devices-carry-tags-a-lease-may-require.md) §3
  (a tag equal to a backend id names that backend) and [ADR 0078](0078-an-android-worker-tries-its-default-image-tag-first-and-falls-back-to-none.md) §2
  (its two attempts run inside one backend, not across them).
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
definition sets to `avd`. A component names the backend and the API level it serves (ADR 0010 §1
narrowed): `redroid` images are the components `redroid-<API level>`, and a
component's in-use count, its removal's block on new devices and the
provision claim match devices on that backend and level, never on the
version string (ADR 0010 §8 narrowed). Adding a backend touches its
own folder and one line in each list.

### 2. Phones belong to the platform

Phones are served whatever backends are listed or running, on three
conditions: `adb` is found (at the SDK root's `platform-tools`, else on
`PATH`), the Android root is valid and the adb port is free. This changes
today's discovery, where the driver starts only when the emulator binary is
there too (`src/drivers/android/sdk-paths.ts`; ADR 0084's Consequences
narrowed): a missing emulator binary now skips only the `avd` backend. A
worker with only `adb` serves phones and Redroid.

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
names neither goes through the backends in order: per backend,
the whole resolution (ADR 0078 §2's default-tag attempt included) with
downloads off; the first success takes it. Else the first backend whose
failure is a missing component runs again with the lease's download setting.
ADR 0078 §2's two attempts therefore run inside one backend, not across
them. `android.defaultImageTag` belongs to `avd` only. A
backend that is not running is not advertised, so a lease that requires it
is refused at once. The contract gains no new lease field, and the gateway
routes on the tags it already routes on, rereading a worker's catalog when
one of its backends starts or stops. A configured worker tag or
`android.virtualTags` entry equal to a backend id names that backend (ADR
0091 §2 and ADR 0092 §3 narrowed for those ids): only that backend's devices
carry it, and doctor warns when the worker does not run the backend.

### 6. One private adb server for every Android virtual backend

Every Android virtual backend connects its devices to simlock's own adb
server on its private port, and the server is kept at stop while any of
them is connected. Phones stay on the default server on 5037 (ADR 0022 §5).
agent-device and `device.exec` receive the port of the server the leased
device is on. A second private server is not ruled out by that; agent-device
takes one virtual adb port, so two servers would need it to take the device's.

### 7. Redroid: the upstream image, the `docker` CLI, a fixed port

- simlock pulls `redroid/redroid` images at run time, on the first lease
  that needs one, as the component `redroid-<API level>`, like an emulator system image, but with no disk estimate, path or reservation: the images live on the engine's disk (ADR 0010 §2 and §3 narrowed). It never
  builds, ships or mirrors an image and never bundles kernel modules. The
  images hold GPL parts and Google's proprietary `libndk_translation`, so
  redistribution would carry obligations simlock cannot meet.
- A Redroid device's `--os` is the API level, as on every Android device.
- simlock talks to any Docker-compatible engine through the `docker` CLI,
  with an optional context or host. Colima is a Docker context. The
  operator installs the engine and makes binder available in its kernel;
  doctor reports what is missing. A backend whose engine does not answer
  at start, or stops answering later, is not running and is retried every
  30 s. Its devices are unreadable meanwhile: their leases run to their TTL,
  and a lease that ends waits with its device in `reclaiming`, which keeps
  its state and its capacity slot until the backend starts again. Startup
  ends none of those leases, ADR 0019 §2's "ended" notwithstanding, and the
  driver reports the backend apart from one whose devices are gone.
- A container runs `--privileged` and carries the label `simlock.instance`
  naming this instance, with `simlock.backend`, `simlock.device` and
  `simlock.port`. Ownership of a container is that label, never its name,
  and there is no root: `/data` stays inside the container and nothing is
  bind-mounted. Each lease gets a new container from the image, so the image
  is the source (ADR 0061 §1 and §2 narrowed) and v1 has no seed or baseline on
  Redroid. Listing, orphans and reality (ADR 0001 §5 and §6) read the label
for a container, not a root. This is the exception to safety rules 1, 7
and 8 named above.
- simlock gives each device a fixed loopback port when it creates it, and
  every start reuses it, so a device keeps one adb serial for its life.
- `--model` takes simlock's shipped Android profiles for screen size and
  density.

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
  whose devices are gone, so startup leaves the first alone and treats the
  second as absent (ADR 0019 §2).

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
