# Drivers

Does: the platform half of every device verb: one [platform driver](platform/AGENTS.md) per platform over its backends.
Flows: [device selection](../../docs/internal/flows/device-selection.md), [Android](android/AGENTS.md), [iOS](ios/AGENTS.md).

## Rules

What core may assume of a driver (`driver-api/driver.ts` `Driver`):

- `resolveSpec` never downloads: it throws `RuntimeMissingError` with `component` when a download could fix it.
- `reclaim` is for physical devices only: a virtual one is destroyed when its lease ends.
- A source (ADR 0061) is never leased; a seed is copied into every virtual device.
- Only core's `ComponentInstaller` installs or removes a component.

What both platforms keep:

- **Where code goes** (ADR 0131 §3): what is useless without one backend is in `<platform>/backends/<id>/`; what several use, beside it. To add one: skill `add-module-or-driver`.
- **Owned root** (ADR 0001). `create` calls `ensureOwnedRoot` (`device-root/`): a missing root is created with `.simlock-owned.json`; a marker must name this instance and platform. The key is `drivers.<platform>.deviceRoot` (absolute). A refusal (`OwnedRootError`) skips that platform only and emits `driver.root-rejected`.
- **Scope every command to the root.** Ownership is membership in the root, never a name prefix. iOS only: under `drivers.ios.deviceSet: "default"` (ADR 0048) simulators stay in Xcode's set with no owned root, and a device is this instance's only when its durable mark names the instance id.
- **Opaque to core.** `address`, `driverData`, `deviceRoot`, `drivers.<platform>.*` and a definition file's keys under `ios.*` or `android.*` are carried unread.
- A driver's `DeviceDataTable` is built without a driver instance, so a device loads where its driver is refused; `productionDeviceDataTables` (`daemon/driver-discovery.ts`) passes both tables on every host.
- A driver imports only `driver-api`, ports, `shared`, `platform/` and its own `device-root/` child, plus the type `DriverConfigEntry` from core's index in a definition file: never the bus, the contract, leasing, the gateway or the daemon.
- **Facts reach the bus through callbacks.** `daemon/driver-discovery.ts` bridges them to an event or the logger.
- **Published lists** (ADR 0148): read only for an install or `component.available`.
- **Prerequisites** (`iosPrerequisites`, `androidPrerequisites`) are no `Driver` method: only `doctor` and `component.available` run them, driver started or not.
- **Passthrough.** The driver owns the scoping flags and the refused verbs (`PassthroughRefusedError`). With a device (`device.exec`) it also fills in or checks the operand and refuses another device, through `other-device-refusal.ts` (ADR 0047). `hasTerminal: false` means `device.exec`: refuse what needs a tty.

## Known gaps

- **A root is an accident boundary, not a security boundary.** `simctl --set <root>` or a raised
  `ADB_LOCAL_TRANSPORT_MAX_PORT` reaches in, and any lease holder can name another Simlock device. Mutually untrusted agents need OS-level isolation. A sandboxed iOS worker
  (`ios.sandbox`, ADR 0103) narrows this for iOS only, and is weaker than a VM: its gaps are on
  the website's "What the iOS sandbox covers".
- **Ownership is proven at startup only.** Reports miss a root swapped by `mv` or a symlink. `doctor --purge-orphans` and `nuke --delete-devices` over a refused iOS driver's set re-prove (`revalidateRoot`)
  before destroying, as a restart does.
- **Physical devices have no accident boundary.** Any host tool sees them; an app another agent
  installs is uninstalled on reclaim. Re-enrol (`simlock device add`) after a deliberate install.
