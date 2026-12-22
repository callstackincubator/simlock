# Android driver

Does: emulators in an owned AVD home and [Redroid](redroid/AGENTS.md) containers behind Simlock's own adb server, and phones on the default adb server.
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md), [screen](screen/AGENTS.md), [input](input/AGENTS.md).

## Rules

Containment:

- Ownership is root membership, proven at boot and in running observations by `emu avd path` against the device's own folder; every copy's AVD is named `simlock`, so never a name.
- The gate (`ownership.ts`): before any `emu kill`, `adb emu avd path` must name this device's own AVD folder. Asked every time, never cached; unreachable, timed out or another path sends nothing.
- Every `adb`, `emulator` and `avdmanager` call carries `ANDROID_AVD_HOME` (the root; a seed's or settle's folder while it is made; a copy's at its boot) and `ANDROID_ADB_SERVER_PORT`, else it reaches the user's AVD home and the shared adb server.
- The user's AVD home and devices.xml are only read, except `destroyLegacy` of an AVD the registry names (safety rule 1).
- A stored port is not trusted after a restart (#52): `destroy` then stops each attached emulator whose `emu avd path` names this AVD; a serial that cannot answer refuses the delete, another path is left alone.
- `listManaged` never lists `<root>/sources/`: a seed is never a device.

Simlock's adb server:

- It runs with the emulator scanner, USB and mDNS off (`ADB_EMU=0`, `ADB_USB=0`, `ADB_MDNS=0`). At start the driver announces every console port of its range, so surviving emulators reattach.
- `drivers.android.adbServerPort` is never 5037.
- The server is stopped by pid only, and only when that pid's command line shows `adb`, `-P <port>` and `nodaemon`; an unreadable one kills nothing. `ADB_REJECT_KILL_SERVER=1` refuses its `kill-server`.
- `dispose` leaves the server and its record when `adb devices` lists an emulator whose console ports are open, for the next daemon to adopt: without it the emulator starts an adb `fork-server` on the port, which the next start refuses as `occupied`.
- A server that cannot start is `AdbServerUnavailableError`: Android is skipped (`driver.adb-server-rejected`). No `adb` is `SdkMissingError`: Android is absent.

Seeds and copies (ADR 0061):

- Every device is a copy of its kind's seed, or of the ready baseline source a lease names (`options.source`); a stale source is refused.
- A baseline save first changes a marker in each settings file and in the app states and waits for Android's `commit_sys_config_file` event for it (30 s in all, then a warning and the save goes on), since `sync` and `reboot -p` lose what Android has not yet written (#2749, #2782). A seed's own first boot skips it.
- A seed is never leased or booted after its snapshot save; a copy of it boots (ADR 0090 §3).
- A seed is judged stale on every provision (system image, emulator version, launch settings), then destroyed and made again. `listSources` reports the reason until things match.
- A source's `config.ini` records `headless` and `gpu` (ADR 0120); an older one has those its hash was made under.
- A settle (ADR 0090) swaps an idle copy of the quick seed in as the kind's seed. A seed's copies, a settle's copy of it and its deletion take turns (`SeedTurns`).
- One make per kind at a time: `Seeds` takes that lock (`seed:<spec key>`) and the device states from `DeviceTable`, never a lock of its own.
- A `making` row of an earlier process, or older than any make takes, is swept at the next listing or make of its kind, its emulator stopped by its path first.
- The driver counts the user's own AVDs that name an image (`foreignDevices`), and core refuses the removal while there are any.

Boot:

- A copy boots from `simlock_boot`. A snapshot that does not load cold-boots the same disk; only the diagnostic `snapshot-cold-boot` shows, when `emulator.log` lacks `Successfully loaded snapshot '`.
- Never `-wipe-data`, except once for a device made before copies; always `-no-snapshot-save`. A recovery boot neither wipes nor loads a snapshot.
- `-grpc` always goes with `-port` (else no gRPC endpoint or `avd/running` file), so a console port claims three ports: itself, the adb port above it and the gRPC port (`GRPC_PORT_OFFSET`).
- `-crash-report-mode never` (a stale dump opens a boot-blocking dialog) is passed only when `emulator -help` lists it: 36.1.9 exits on it (#1297). It deletes the dumps in the emulator's database, so `ANDROID_EMU_CRASH_REPORTING_DATABASE` names a file in the root.
- `-feature -WiFiPacketStream` is on every launch (#1586): copies share their seed's Wi-Fi MAC, so netsim's one Wi-Fi network drops all but one. A seed made without it is stale.
- Ready is more than `sys.boot_completed`: `emu avd path` must name the device's own folder (else `DriverCrashError`), and `pm path android` must answer: after a snapshot load the boot properties pass first.
- `android.emulator.cores` goes into `config.ini`, never `-cores`: a snapshot does not load under another count.

Physical phones:

- The 5037 server is never started, stopped or adopted on purpose, but a physical `adb` command (`listAttachedPhysical`'s `devices -l` too) may start it when nothing listens. Under `android.networkDevices` (ADR 0080) a phone is its `ro.serialno`, not its address.
- Before every command `DefaultAdbServerGate.check`: the 5037 server's protocol must equal Simlock's `adb version` (nothing listening is open). A mismatch or unreadable answer sends no command and shows as advisory `adb-protocol-mismatch`.

Profiles and components:

- Profile sources are read in order: the library, the SDK (`avdmanager list device`), the user's devices.xml. The first case-insensitive name match wins and classes the model; a devices.xml name the library shadows is advisory `device-profile-hidden`.
- The sdkmanager catalog is never read. Catalog `legacy` is the SDK device definition's `deprecated` flag, read from the cmdline-tools jar; else none.
- Existing devices are not re-checked for fit. A licence refusal runs `sdkmanager --licenses` only under `downloads.acceptAndroidLicenses`, else `AndroidLicenseNotAcceptedError`; download permission never implies consent.

Tunnels (`device-tcp.ts`):

- `reverse` listens on a free loopback port of the worker's tunnel range (`TUNNEL_PORT_FIRST` to `TUNNEL_PORT_LAST`) and runs `adb reverse --no-rebind` on the device's own server: Simlock's for an emulator, the 5037 one behind the gate for a phone.
- `connect` opens the device port through `openDeviceSocket` on the screen's target, with no `adb forward`: a dead worker leaves nothing listening.
- `close` removes the rule, then the listener. A failed removal keeps the listener, closing every connection at once, until the driver's `destroy` of an emulator or `reclaim` of a phone frees the port (`release`). Safety rule 1 on a phone: only that `reverse --remove` touches its rules; reclaim runs no `reverse --remove-all` or `forward --remove`, reads `reverse --list` and frees only ports no rule points to (a failed read frees none).
- `sweep`, which the daemon calls before any request is served, removes from every present, idle, owned emulator the rules whose host side is in the tunnel range. On a leased emulator and on any phone it removes nothing and holds the ports those rules point to. A failed removal warns; reclaim and start go on. A leased emulator or a phone whose `reverse --list` failed in the sweep is listed again before each `reverse` picks a port (once that listing works it holds its ports); if it fails again the port is still handed out, with a warning (a Redroid device lists again the same way, but its `warn` says nothing).

## Known gaps

- **A server with no record is `occupied`.** Find it with `lsof` (Windows: `Get-NetTCPConnection -LocalPort <port>`; the message names `lsof` only), or move `drivers.android.adbServerPort`.
- **A physical command can restart a 5037 server of another protocol (ADR 0022 §5).** adb's client restarts one started between the gate and the command. Run every adb on the host from one platform-tools.
- **Port checks are partial.** A port handed out but not yet booted reads free to another instance.
