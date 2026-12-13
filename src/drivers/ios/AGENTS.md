# iOS driver

Does: simulators in an owned `simctl` device set, slimmed on request, and USB iPhones and iPads via `devicectl`.
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [input](input/AGENTS.md).

## Rules

The device set:

- Under `drivers.ios.deviceSet: simlock`, never `simctl` without `--set`, except three unscoped calls: `findLegacy`, `destroyLegacy`, and the read-only `simctl list -j devices` of `listComponents`.
- Under `default` (ADR 0048) the set is Xcode's own: never `--set`, no owned root, and never act on a device whose durable mark does not name this instance. `listManaged` lists only those, and `findLegacy` answers `undefined`.
- `ios.simulator.headless: false` needs `default`: the `simlock` set has no DeviceHub, so iOS is refused (`invalid-device-set`). Simulators left in the set given up refuse iOS too (`device-set-changed`).
- `ios.sandbox` sandboxes each leased simulator (ADR 0103).
- The erasable mark is written before the durable one, never both at once. Under `default` a failed mark write deletes the new simulator first.

Resolve and boot:

- A slim spec is returned only for a slim request the driver will slim; the registry alone records a device's mode.
- `RuntimeMissingError` is only for what a download can fix; an OS outside the device type's range, an installed runtime not paired with the type, and anything below iOS 16 are refused instead.
- A boot is `simctl rename` (prepare only: label, else stored name), `simctl boot`, `bootstatus -b`, then `listapps`, on one deadline: bootstatus can end before the installer is ready.
- The boot line (ADR 0117, `boot-line.ts`): every simulator boot takes a turn, first come first served, `ios.simulator.maxConcurrentBoots` at a time (default 1). A `makeReady` holds its turn from `simctl boot` to the end of its last readiness step (the slim readback for a slim device); a seed's throwaway boot and a settle's boot hold one for `bootAndWait` only, so a settle's idle wait holds none. The copy, rename, overrides write, sandbox preparation and app database check stay before the line. A boot's time limit starts with its turn, so waiting spends none of it; any exit, a throw included, gives the turn back. A device's `bootDuration` includes the wait. The line is in memory.
- Slim (ADR 0060), on `prepare` of a slim spec only: the managed labels are merged into `disabled.plist` before the boot (other entries kept; a failed write is logged), then `launchctl print-disabled system` is read back. A label not as written is `full`; a failed readback is `slim`; both call `onSlimSkipped`, logged only. All as written and written: `slim`, and `onSlimmed` is `device.slimmed`. No label written off and no kept category: `full`, no readback.
- Named services (ADR 0083): `exclude` beats `include` beats a category; `simlock-managed.json` records the names, so one dropped from both is written back on. An older baseline keeps a dropped name off: `include` it.
- Slim `except` (ADR 0066), needs (ADR 0105): the labels of an excepted category, and of a need this worker turns off, are written `false` last, beating `exclude`; one not read back enabled: `KeptCategoriesError`. A met need is not kept. Unknown `except` name: `BAD_REQUEST`.
- A recovery boot writes no slim overrides, reads none back. DeviceHub clipboard isolation is set and read back before preparation and recovery boots; a failure warns.
- `launchdOverridesRoot` is outside the device set: `destroy` and each seed deletion remove their folder after `simctl delete`.
- After every boot and before the readback, `runAfterBoot` (`boot-courtesies.ts`) runs the volume step, then the window step.
- Volume (`ios.simulator.audio: false`): apps play at volume 0. A baseline is not silenced.
- Window (`ios.simulator.headless: false`): DeviceHub is opened in the background and leaves started devices running when it quits. Only a non-zero exit of that open means it is missing; Simulator.app is then opened, detached. It overrides clipboard isolation.

Seeds (ADR 0061):

- A simulator is a copy of its kind's seed (ADR 0104): `simctl create`, then `cloneTree` of the seed's `data` over its own. A failed clone deletes the new simulator, warns once and uses `simctl clone` until restart. A seed is known by its `ios_source_data` row, not its name, and lives in the sources set (`sources` in the owned set, a root of its own under `default`).
- A seed is made from a throwaway (ADR 0076): `simlock-seed-<id>` is booted once, shut down, cloned unbooted into the sources set, then deleted with its log folder; a folder that cannot be deleted is logged, one that cannot is a failed make.
- A source records its lineage and, in `ios_source_files`, the files and links naming it. A copy keeps its source's lineage and, before its first boot, has those files and links swapped to its own UDID; a failed step deletes it. No lineage: a seed is remade, a baseline stale, and so is a settled seed saved before ADR 0104.
- App database (ADR 0104): a copy keeps the app database its source recorded and rewrites its checksum after the swap; any other is deleted, one warn per source. A prepare boot warns once per runtime if it rebuilt one.
- Two provisions of a kind make one seed; copies of a seed and its deletion take turns.
- A make waits, to a limit, for the throwaway's global settings file to hold the first boot's language key; a quick seed saved without it is made again once.
- A settle (ADR 0090) swaps a ready quick seed for its idle copy; a simulator it cannot delete keeps a `making` row for the next start's sweep.
- A `clone` or `create` waits `ios.simulator.createTimeoutMs`. At the limit it fails but `simctl` runs on: the UDID it later prints is deleted, the seed's deletion waits for it, and 5 silent minutes more kills and logs it.
- A `making` row of another process is swept at the first `listSources`, with its throwaway; one of this process, once older than any make takes, at the next make of its kind; never a settle's.
- `destroy` and a seed's deletion count `Invalid device` as gone, drop its record. `removeComponent` deletes the runtime's seeds, then its settle rows.

Physical, passthrough, screen:

- `devicectl` over `device.exec` is an allow-list (`devicectlExecCommand`): what is not on the reviewed list is refused, and so is every option that names a host path.
- Screen: stdout is the frames, stdin the program's liveness, and closing stdin is the stop. The daemon's own `SIMLOCK_IOS_DEVICE_SET` and `SIMLOCK_COREDEVICE_INFO_PLIST` reach neither program; the driver sets the first for a `simlock`-set simulator only.
- An iPhone below iOS 27 is `ScreenUnavailableError`; an unreadable version goes on. The iPhone program enforces its CoreDevice pin: another major exits 69, a 503 for the viewer.

Tunnels (`device-tcp.ts`):

- A simulator has no network of its own: its sockets are the worker's. Unsandboxed, a listener is the lease's only when a word of its process's environment is exactly `SIMULATOR_UDID=<the lease's UDID>`; sandboxed, ADR 0103.
- `reverse` listens on the device port itself on both loopbacks, and is refused `TUNNEL_PORT_IN_USE` when anything answers on either, a wildcard listener included.
- No rule sits on a simulator: `sweep` does nothing, and a `reverse`'s `close` sets `holdsDeviceRule: false`, so a lease end with an aborted signal runs it.

## Known gaps

- **A restart between `simctl create` and the durable mark under `default` (#968)** leaves an unlisted `simlock-<id>` simulator; `simctl delete` it.
- **Runtime downloads outlive deletion (#79):** reclaim in Xcode Settings.
- **Slim costs (#87, #172).** Below iOS 18.5 a slim request gets `full`. Slim loses push, Spotlight, StoreKit, universal links, Siri, iCloud sync; use `--mode full`.
- **The overrides file is undocumented:** if Apple ignores it, the readback grants `full`.
- **A cold slim lease takes a full cold boot;** MCP clients need a longer timeout.
- **A recovered slim device runs full but is recorded `slim` (#174)** until its next `makeReady`.
- **A screen stream can freeze after a reboot:** reopen the Screen tab.
- **An iPhone's rotation has not run on hardware**; a Duo's panel switch is.
- **A foldable's stream follows SpringBoard's `DisplayContentMode` log** (ADR 0075): another wording keeps the panel picked at open.
- **A SIGKILLed capture cannot stop its CoreDevice stream**.
- **A new Xcode major turns iPhone streams off** until `vendor/screen-capture/Stubs/` is checked and the pin moves.
- **Untested on an iPhone:** DeviceHub or Xcode showing the device during a stream, the holder's `devicectl` then, and `stop()` ending it.
