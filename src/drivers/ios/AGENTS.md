# iOS driver

Does: the device set, the screen and the input its backends share: [simulators](backends/simctl/AGENTS.md), [iPhones](backends/devicectl/AGENTS.md).
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [input](input/AGENTS.md).

## Rules

The device set:

- Under `drivers.ios.deviceSet: simlock`, never `simctl` without `--set`, except `findLegacy`, `destroyLegacy`, the read-only `simctl list -j devices` of `listComponents`, and ADR 0128's nuke-only cleanup driver.
- Under `default` (ADR 0048) the set is Xcode's own: never `--set`, no owned root, never act on a device whose durable mark does not name this instance. `listManaged` lists only those; `findLegacy` answers `undefined`.
- `ios.simulator.headless: false` needs `default`: the `simlock` set has no DeviceHub, so iOS is refused (`invalid-device-set`). Simulators left in the set given up refuse iOS too (`device-set-changed`).

Screen:

- stdout is the frames, stdin the program's liveness, and closing stdin is the stop. `SIMLOCK_IOS_DEVICE_SET` and `SIMLOCK_COREDEVICE_INFO_PLIST` of the daemon reach neither program; the driver sets the first for a `simlock`-set simulator only.
- An iPhone below iOS 27 is `ScreenUnavailableError`; an unreadable version goes on. The iPhone program enforces its CoreDevice pin: another major exits 69, a 503 for the viewer.

## Known gaps

- **A screen stream can freeze after a reboot:** reopen it.
- **A foldable's stream follows SpringBoard's `DisplayContentMode` log** (ADR 0075): another wording keeps the opening panel.
- **A SIGKILLed capture cannot stop its CoreDevice stream**.
- **A new Xcode major turns iPhone streams off** until `vendor/screen-capture/Stubs/` is checked and the pin moves.
- **Untested on an iPhone:** its rotation, DeviceHub or Xcode showing the device in a stream, the holder's `devicectl` then.
