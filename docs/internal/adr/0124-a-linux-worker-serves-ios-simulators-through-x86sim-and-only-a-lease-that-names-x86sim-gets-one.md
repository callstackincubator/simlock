# 0124. A Linux worker serves iOS simulators through x86Sim, and only a lease that names x86sim gets one

- **Status:** Proposed
- **Date:** 2026-12-15
- **Feature:** [#2429](https://github.com/callstackincubator/simlock/issues/2429) (request [#2284](https://github.com/callstackincubator/simlock/issues/2284)). The commands, messages, fields and stored columns are in the feature's design tables.
- **Narrows:** [ADR 0102](0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md)
  §3 ("iOS has one way to make devices and carries no backend id": on Linux
  it has one, `x86sim`) and §5 (a lease with no `requires` naming a backend
  may be made on every running backend: not on a requires-only one).

## Context

Simlock serves iOS simulators only on macOS, through Xcode's `simctl`. The
iOS driver is built only when the host is `darwin`.

[x86Sim](https://github.com/x86sim/x86sim) runs Apple's iOS simulator
runtimes on x86-64 Linux, also inside WSL 2 on Windows. Its command line
follows `simctl` for app work, but it creates, boots and deletes devices
with its own commands. It draws on the CPU under WSL 2, it is young and
fast-moving, and the project has no machine to test it on. Nothing it does
is Xcode: no `simctl`, no DeviceHub, no screen program Simlock ships, no
slim overrides, no macOS sandbox, no agent-device runner.

Teams that run it keep a hand-built pool beside Simlock. They asked either
for x86Sim leases or for a public driver API. A public API would freeze
most of the `Driver` interface (about forty members, some handing out the
worker's database), and `SIMLOCK_DRIVERS_MODULE`, the only hook today,
replaces every driver rather than adding one.

An agent that asks for "an iOS simulator" expects `simctl`. A gateway that
fronts Macs and x86Sim workers must not hand it an x86Sim device by
chance.

## Decision

### 1. x86Sim is a built-in iOS backend on x86-64 Linux

A Linux worker that finds `x86sim` on its PATH builds an iOS driver whose
one backend is `x86sim`. It never runs beside the `simctl` driver: x86Sim
runs only on Linux, `simctl` only on macOS, so one host has at most one
iOS driver, as core requires. `ios.virtualDevices: false` makes iOS
phones-only there, as on any worker. Simlock refuses an x86Sim older than
0.16.0, one built from source (it ignores the data folder Simlock sets), a
host that is not x86-64, and `ios.sandbox.enabled: true`, and says why.
What `x86sim check` reports is a `doctor` finding and never turns iOS off,
so a worker with no runtime yet can still download one. An x86Sim worker
serves full mode only. No public driver API is
added; `SIMLOCK_DRIVERS_MODULE` stays a test seam.

### 2. A requires-only backend is reached only by naming it

A driver may mark backends that a lease reaches only by naming them in
`requires`. `x86sim` is one. On the worker, a lease that names none of
them is never made on one; when no other backend runs, it is refused
`UNKNOWN_MODEL`, naming `--requires x86sim`. A worker whose every running
backend of a platform is requires-only says so in its catalog, and a
gateway never routes a plain lease of that platform to it, refusing it
`UNKNOWN_MODEL` when no other worker serves it. The warm pool never warms
a requires-only backend.

A baseline records the backend that saved it and is restored only on that
backend. A lease naming an x86Sim baseline counts as naming `x86sim`, on
the worker and in a gateway, so it needs no `--requires`. In a gateway, a
plain lease's model, runtime and capacity checks leave out the workers it
cannot reach, so it is refused at once rather than queued.

```mermaid
flowchart TD
  L[lease --platform ios] --> R{requires names x86sim?}
  R -- yes --> X[x86Sim workers only]
  R -- no --> M{a worker serves iOS without x86sim?}
  M -- yes --> Mac[that worker: a simctl simulator]
  M -- no --> U[UNKNOWN_MODEL: ask with --requires x86sim]
```

### 3. Simlock's x86Sim devices live in a folder it owns

`X86SIM_DATA` and `X86SIM_CACHE` point into the iOS owned root, so
Simlock's devices, runtimes and saved states never mix with the user's own
x86Sim phones. Ownership is membership of that root, as ADR 0001 has it.
Runtimes are components, downloaded into the root by
`simlock component install`.

Seeds and baselines are x86Sim saved states (`x86sim saved save` of a
stopped device, `saved restore` into a new one), so every device is still
a copy of a source, as ADR 0061 has it. The first lease of a kind boots a
throwaway to its home screen and saves it as the kind's seed; later
devices skip the first boot's work. A seed is never settled in the
background, and a seed or baseline saved under another x86Sim version is
stale. The warm pool never warms a requires-only backend.

A baseline records the backend that saved it and is restored only on that
backend. A lease naming an x86Sim baseline counts as naming `x86sim`, on
the worker and in a gateway, so it needs no `--requires`. In a gateway, a
plain lease's model, runtime and capacity checks leave out the workers it
cannot reach, so it is refused at once rather than queued.

### 4. An x86Sim lease has one command: `simlock x86sim`

The holder runs `x86sim` through Simlock, with the leased device filled in
and every other device refused, as `simctl` and `adb` are (ADR 0047). Only
verbs that act on that one device run. `simctl` and `devicectl` are
refused naming `simlock x86sim`. Slim mode, Simlock's screen stream and
input socket, the sandbox and agent-device are not served on x86Sim, and
answer as they do for any device or worker without them. A physical iOS
lease on an x86Sim worker answers `NO_DRIVER`, as before.

### 5. What Simlock expects of x86Sim is read from its source

The backend's fakes answer what x86Sim's source and JSON schemas at
0.16.0-pre1 say it prints. No hardware test runs it. The backend ships as
preview in the docs.

## Consequences

- A Linux or WSL worker can join a gateway beside Macs and serve iOS leases that ask for `x86sim`; a plain iOS lease keeps going to Macs.
- A team gets per-lease x86Sim devices with Simlock's queueing, capacity, cleanup, seeds and baselines instead of a hand-built pool.
- A newer x86Sim can change an output Simlock reads, and only a user will notice. The floor version and preview status are the stated cost.
- A runtime the user already downloaded into their own x86Sim folder is downloaded again into Simlock's. On a file system without reflinks each seed and baseline is a full copy.
- A second requires-only backend on any platform needs no new rule.

## Rejected

- **A public driver API.** It would make most of the worker's internals a versioned promise, for one integration that can live in this repo.
- **Plain iOS leases may land on x86Sim, in backend order, as on Android.** An agent written for Mac simulators would get a device without `simctl` and fail.
- **An operator setting making x86Sim a worker's default for plain leases.** The same failure, behind a gateway that mixes the two.
- **The user's own x86Sim folder, with devices marked as Simlock's.** No second runtime download, but cleanup would rest on a mark instead of membership, as ADR 0048 had to for Xcode's own set.
- **Mapping `simlock simctl` onto x86Sim.** A translation layer to keep in step with two tools, for verbs that already share names.
