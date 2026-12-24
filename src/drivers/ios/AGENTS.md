# iOS driver

Does: the device set, the screen and the input its backends share: [simulators](backends/simctl/AGENTS.md), [iPhones](backends/devicectl/AGENTS.md).
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [input](input/AGENTS.md).

## Rules

The device set:

- Under `drivers.ios.deviceSet: simlock`, never `simctl` without `--set`, except `findLegacy`, `destroyLegacy`, the read-only `simctl list -j devices` of `listComponents`, ADR 0128's nuke-only cleanup driver, and simslim's read-only listing of Xcode's sets.
- Under `default` (ADR 0048) the set is Xcode's own: never `--set`, no owned root, never act on a device whose durable mark does not name this instance. `listManaged` lists only those; `findLegacy` answers `undefined`.
- `ios.simulator.headless: false` needs `default`: the `simlock` set has no DeviceHub, so iOS is refused (`invalid-device-set`). Simulators left in the set given up refuse iOS too (`device-set-changed`).

Screen:

- stdout is the frames, stdin the program's liveness, and closing stdin is the stop. The daemon's own capture variables reach no program; the driver sets `SIMLOCK_IOS_DEVICE_SET` for a `simlock`-set simulator only.
- An iPhone's screen (ADR 0136): CoreDevice, or USB where CoreDevice cannot serve it. Only exit 69 before a frame moves a stream to USB. The daemon never asks for the Camera.

## Known gaps

- **A screen stream can freeze after a reboot:** reopen it.
- **A foldable's stream follows SpringBoard's `DisplayContentMode` log** (ADR 0075): another wording keeps the opening panel.
- **A SIGKILLed capture cannot stop its CoreDevice stream**.
- **USB is measured on an iPhone 8 only.**
- **A new Xcode major may break CoreDevice streams** until `vendor/screen-capture/Stubs/` is checked.
- **Untested on an iPhone:** its rotation, DeviceHub or Xcode showing the device in a stream, the holder's `devicectl` then.
