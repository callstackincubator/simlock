# Android AVD backend

Does: emulators in an owned AVD home, each a copy of a seed.
Flows: [Android](../../AGENTS.md).

## Rules

Containment:

- Ownership is root membership, proven at boot and in running observations by `emu avd path` against the device's own folder; every copy's AVD is named `simlock`, so never a name.
- The gate (`ownership.ts`): before any `emu kill`, `adb emu avd path` must name this device's own AVD folder. Never cached; no answer or another path sends nothing.
- A stored port is not trusted after a restart (#52): `destroy` stops each attached emulator whose `emu avd path` names this AVD; a serial that cannot answer refuses the delete.
- `listManaged` never lists `<root>/sources/`: a seed is never a device.

Seeds and copies (ADR 0061):

- Every device is a copy of its kind's seed, or of the ready baseline source a lease names (`options.source`); a stale source is refused.
- A seed is never leased or booted after its snapshot save; a copy of it boots (ADR 0090 §3).
- A seed is judged stale on every provision (system image, emulator version, launch settings), then destroyed and made again; `listSources` reports the reason.
- A source's `config.ini` records `headless` and `gpu` (ADR 0120); an older one has those its hash was made under.
- A settle (ADR 0090) swaps an idle copy of the quick seed in as the kind's seed. A seed's copies, a settle's copy of it and its deletion take turns (`SeedTurns`).
- A `making` row of an earlier process, or older than any make takes, is swept at the next listing or make of its kind, its emulator stopped by its path first.
- Core refuses an image's removal while the user's own AVDs name it (`foreignDevices`).

Boot:

- A copy boots from `simlock_boot`. A snapshot that does not load cold-boots the same disk; only the diagnostic `snapshot-cold-boot` shows, when `emulator.log` lacks `Successfully loaded snapshot '`.
- Never `-wipe-data`, except once for a device made before copies; always `-no-snapshot-save`. A recovery boot neither wipes nor loads a snapshot.
- `-grpc` always goes with `-port` (else no gRPC endpoint or `avd/running` file), so a console port claims three ports: itself, the adb port above it and the gRPC port (`GRPC_PORT_OFFSET`).
- `-crash-report-mode never` (a stale dump opens a boot-blocking dialog) is passed only when `emulator -help` lists it: 36.1.9 exits on it (#1297). It deletes the dumps in the emulator's database, so `ANDROID_EMU_CRASH_REPORTING_DATABASE` names a file in the root.
- `-feature -WiFiPacketStream` is on every launch (#1586): copies share their seed's Wi-Fi MAC, so netsim's one Wi-Fi network drops all but one. A seed made without it is stale.
- Ready is more than `sys.boot_completed`: `emu avd path` must name the device's own folder (else `DriverCrashError`), and `pm path android` must answer: after a snapshot load the boot properties pass first.
- `android.emulator.cores` goes into `config.ini`, never `-cores`: a snapshot does not load under another count.

Profiles and components:

- Profile sources are read in order: the library, the SDK (`avdmanager list device`), the user's devices.xml. The first case-insensitive name match wins and classes the model; a devices.xml name the library shadows is advisory `device-profile-hidden`.
- The sdkmanager catalog is never read. Catalog `legacy` is the SDK device definition's `deprecated` flag, read from the cmdline-tools jar; else none.
- A licence refusal runs `sdkmanager --licenses` only under `downloads.acceptAndroidLicenses`, else `AndroidLicenseNotAcceptedError`; download permission never implies consent.

## Known gaps

- **Port checks are partial.** Another instance reads an unbooted port as free.
