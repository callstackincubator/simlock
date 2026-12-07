# iOS driver

Does: simulators in an owned `simctl` device set, slimmed on request, and USB iPhones and iPads via `devicectl`.
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [input](input/AGENTS.md).

## Rules

The device set:

- Under `drivers.ios.deviceSet: simlock`, never `simctl` without `--set`, except three unscoped calls: `findLegacy`, `destroyLegacy`, and the read-only `simctl list -j devices` of `listComponents`.
- Under `default` (ADR 0048) the set is Xcode's own: never `--set`, no owned root, and never act on a device whose durable mark does not name this instance. `listManaged` lists only those, and `findLegacy` answers `undefined`.
- `ios.simulator.headless: false` needs `default`: the `simlock` set has no DeviceHub, so iOS is refused (`invalid-device-set`). Simulators left in the set given up refuse it too (`device-set-changed`); that check reads files only.
- A worker may sandbox each simulator it leases; ADR 0103 holds the rules.
- The erasable mark is written before the durable one, never both at once. Under `default` a failed mark write deletes the new simulator first.

Resolve and boot:

- A slim spec is returned only for a slim request the driver will slim; the registry alone records a device's mode.
- `RuntimeMissingError` is only for what a download can fix: an OS outside the device type's range, an installed runtime not paired with the type, and anything below iOS 16 are refused instead.
- A boot is `simctl rename` (prepare only: label, else stored name), `simctl boot`, `bootstatus -b`, then `listapps` until it succeeds, on one deadline: bootstatus can finish before the installer is ready.
- Slim (ADR 0060), on `prepare` of a slim spec only: the managed labels are merged into the simulator's `disabled.plist` before the boot (others kept; a failed write is logged), and `launchctl print-disabled system` is read back after it. A label not as written is `full`; a failed readback is `slim`; both call `onSlimSkipped`, logged only. All as written and the write ok: `slim`, and `onSlimmed` is `device.slimmed`. Nothing written off and no kept category: `full`, no readback.
- Named services (ADR 0083): `exclude` beats `include` beats a category; `simlock-managed.json` records the names, so a name dropped from both is written back on. An older baseline keeps a dropped name off; `include` it.
- Slim `except` (ADR 0066): an excepted category's labels are written `false`; an unknown name is `BAD_REQUEST`; a kept label not read back throws `KeptCategoriesError`.
- A recovery boot writes no slim overrides and reads nothing back. DeviceHub clipboard isolation is set, read back, before preparation and recovery boots (not `false`: refused); ready default-set simulators reboot under the claim before a grant.
- `launchdOverridesRoot` is outside the device set: `destroy` and each seed deletion remove its folder after `simctl delete`.
- After every boot and before the readback, `runAfterBoot` (`boot-courtesies.ts`) runs the volume step, then the window step.
- Volume (`ios.simulator.audio: false`): apps play at volume 0. A baseline source is not silenced.
- Window (`ios.simulator.headless: false`): DeviceHub is opened in the background and leaves started devices running when it quits. Only a non-zero exit of that open means it is missing; Simulator.app is then opened, detached. It overrides clipboard isolation.

Seeds (ADR 0061):

- A simulator is a clone of its kind's seed. A seed is known by its `ios_source_data` row, never by name, and lives in the sources set (`sources` in the owned set, a root of its own under `default`), in no `listManaged` or `simlock simctl list`.
- A seed is made from a throwaway (ADR 0076): `simlock-seed-<id>` is booted once, shut down, cloned unbooted into the sources set, then deleted with its log folder; `saveSource` deletes the saved-from lease's log folder too. A log folder that cannot be deleted is logged; a throwaway that cannot fails the make.
- A source records its lineage and, in `ios_source_files`, the files and links naming it, after flushing its WALs. A clone keeps its source's lineage and, before its first boot, has its `com.apple.LaunchServices-*.csstore` deleted and those files and links swapped to its own UDID; a failed drop or swap deletes it. No lineage: a seed is remade, a baseline is stale.
- Two provisions of a kind make one seed; its clones and its deletion take turns.
- A settle (ADR 0090) swaps a ready quick seed for its idle copy; a simulator it cannot delete keeps a `making` row for the next start's sweep.
- A `clone` or `create` waits `ios.simulator.createTimeoutMs`. At the limit it fails but `simctl` runs on: the UDID it later prints is deleted, the seed's deletion waits for it, and 5 silent minutes more kills and logs it.
- A `making` row of another process is swept at the first `listSources`, with its throwaway; one of this process, once older than any make takes, at the next make of its kind, never a settle's.
- A seed `simctl delete` calls `Invalid device` is gone: its row is dropped. `removeComponent` deletes the runtime's seeds first, then its settle rows.

Physical, passthrough, screen:

- `devicectl` over `device.exec` is an allow-list (`devicectlExecCommand`): what is not on the reviewed list is refused, and so is every option that names a host path.
- Screen: stdout is the frames, stdin the program's liveness, and closing stdin is the stop. Key frames keep coming on a still screen. The daemon's own `SIMLOCK_IOS_DEVICE_SET` and `SIMLOCK_COREDEVICE_INFO_PLIST` reach neither program; the driver sets the first for a `simlock`-set simulator only.
- An iPhone below iOS 27 is `ScreenUnavailableError`; an unreadable version goes on. The iPhone program enforces its CoreDevice pin: another major exits 69 (a 503 for the viewer).

Tunnels (`device-tcp.ts`):

- A simulator has no network of its own: its sockets are the worker's. A listener is the lease's only when a word of its process's environment is exactly `SIMULATOR_UDID=<the lease's UDID>`, checked on every connection.
- On a sandboxed worker (ADR 0103) the lease's processes are those under its root `launchd_sim`, found by the parent chain, never by the environment, which a process writes itself. A forward tunnel dials only such a listener, and a `reverse` hands on only a connection whose opener, found by its local port, is such a process; any other is closed.
- On a sandboxed worker `reverse` opens only the ports in `ios.sandbox.reversePorts` (`TUNNEL_PORT_NOT_ALLOWED` otherwise): `jail-grants.ts` has `simlock-jail issue` make a token, appends a `grant` line, and waits 2 s for the library's acknowledgement before the listeners open; `close` appends the `release`. A start releases the port grants a crash left, and a recovery boot or a root `launchd_sim` simlock did not boot (found by `listManaged`) grants the open tunnels' ports again.
- `reverse` listens on the device port itself on both loopbacks, and is refused `TUNNEL_PORT_IN_USE` when anything answers on either, a wildcard listener included.
- No rule sits on a simulator: `sweep` does nothing, and a `reverse`'s `close` sets `holdsDeviceRule: false`, so a lease end with an aborted signal still runs it.

## Known gaps

- **A restart between `simctl clone` and the durable mark under `default` (#968)** leaves one unlisted `simlock-<id>` simulator in Xcode's set. Delete it with `simctl delete`.
- **Runtime downloads outlive deletion (#79).** Reclaim them in Xcode → Settings → Platforms.
- **Slim costs (#87, #172).** Below iOS 18.5 a slim request gets `full`. Slim devices lose push, Spotlight, StoreKit, universal links, Siri, iCloud sync; use `--mode full`.
- **The overrides file is undocumented.** If Apple ignores it, the readback grants `full`.
- **A recovered slim device runs full but is recorded `slim` (#174)** until `makeReady`.
- **A cold slim lease takes a full cold boot;** MCP clients need a longer timeout.
- **A screen stream can freeze after a reboot under its lease:** the capture checks the boot at start only; reopen the Screen tab.
- **An iPhone's rotation has not run on hardware**; only a Duo's panel switch is proven.
- **A foldable's stream follows SpringBoard's `DisplayContentMode` log** (ADR 0075): another wording leaves it and taps on the panel picked at open; a tap between a fold and the new size lands on the old panel.
- **A capture killed by SIGKILL cannot stop its CoreDevice stream**, and neither can a stop while `startMediaStream` runs past its limit.
- **A new Xcode major turns iPhone streams off** until `vendor/screen-capture/Stubs/` is checked against it and the pin moves.
- **Untested on an iPhone:** DeviceHub or Xcode showing the device during a stream; the holder's `devicectl` commands then; `stop()` ending the stream.
