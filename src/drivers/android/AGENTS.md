# Android driver

Does: what its backends share (SDK, Simlock's adb server, screen, input, tunnels): [emulators](backends/avd/AGENTS.md), [phones](backends/adb/AGENTS.md), [Redroid](backends/redroid/AGENTS.md).
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [screen](screen/AGENTS.md), [input](input/AGENTS.md).

## Rules

- Every `adb`, `emulator` and `avdmanager` call carries `ANDROID_AVD_HOME` (the root; a seed's or settle's folder while it is made; a copy's at its boot) and `ANDROID_ADB_SERVER_PORT`, else it reaches the user's AVD home and the shared adb server.
- The user's AVD home and devices.xml are only read, except `destroyLegacy` of an AVD the registry names (safety rule 1).

Simlock's adb server:

- It runs with the emulator scanner, USB and mDNS off (`ADB_EMU=0`, `ADB_USB=0`, `ADB_MDNS=0`). At start every console port of the range is announced, so surviving emulators reattach.
- `drivers.android.adbServerPort` is never 5037.
- The server is stopped by pid only, and only when that pid's command line shows `adb`, `-P <port>` and `nodaemon`; an unreadable one kills nothing. `ADB_REJECT_KILL_SERVER=1` refuses its `kill-server`.
- `dispose` leaves the server and its record when `adb devices` lists an emulator whose console ports are open, for the next daemon to adopt: else the emulator starts an adb `fork-server` there, which the next start refuses as `occupied`.
- A server that cannot start is `AdbServerUnavailableError`: Android is skipped (`driver.adb-server-rejected`). No `adb` is `SdkMissingError`: Android is absent.

Tunnels (`device-tcp.ts`):

- `reverse` listens on a free loopback port of the worker's tunnel range (`TUNNEL_PORT_FIRST` to `TUNNEL_PORT_LAST`) and runs `adb reverse --no-rebind` through the device's own backend.
- `connect` opens the device port through `openDeviceSocket` on the screen's target, with no `adb forward`: a dead worker leaves nothing listening.
- `close` removes the rule, then the listener. A failed removal keeps the listener, closing every connection at once, until the device's `destroy` or `reclaim` frees the port (`release`). Safety rule 1 on a phone: only that `reverse --remove` touches its rules; reclaim runs no `reverse --remove-all` or `forward --remove`, reads `reverse --list` and frees only ports no rule points to (a failed read frees none).
- `sweep`, run before any request is served, removes from every present, idle, owned emulator the rules whose host side is in the tunnel range; on a leased emulator and any phone it removes nothing and holds those rules' ports. A failed removal warns; reclaim and start go on. A leased emulator or phone whose `reverse --list` failed is re-listed before each `reverse`; failing again hands the port out with a warning.

## Known gaps

- **A server with no record is `occupied`.** Find it with `lsof` (Windows: `Get-NetTCPConnection -LocalPort <port>`; the message names `lsof` only), or move `drivers.android.adbServerPort`.
