# Android Redroid backend

Does: Android devices that are privileged Redroid containers on the operator's Docker engine (Docker or Colima), as the `redroid` backend of the Android platform driver.
Flows: [Android driver](../AGENTS.md), [drivers](../../AGENTS.md).

## Rules

Ownership and the engine:

- A container is Simlock's by its `simlock.instance` label, never its name or its serial (ADR 0102 §6, safety rules 1, 7 and 8). `listManaged` asks for this instance's `simlock.backend=redroid` containers; only `doctor --purge-orphans` destroys one the registry does not hold.
- Every `docker` call goes through `ProcessRunner` with the bound of its verb (`docker.ts`), aimed at the operator's engine with `--context` or `DOCKER_HOST`. Simlock pulls no image and ships none: an image is installed when `docker image inspect` finds it.
- The backend runs only while the engine answers as Linux. `check` asks again at every 30 s tick of the platform driver's supervisor, and a failed `docker ps` in `listManaged` is the same `BackendRejectedError`.

Ports and serials:

- A device's port is the first of 5700 to 5799 that no container of any instance holds (`simlock.port`) and no program listens on. The engine does not see a macOS listener, so the probe is the allocator's own.
- The port is stored and reused at every boot, never read back from the engine. The serial `127.0.0.1:<port>` lives on Simlock's adb server, never 5037.
- `adb connect` exits 0 when it is refused and prints `failed to connect`, so its text decides. A boot poll connects again before each `getprop`, since a restarted container is `offline` until it is.

What a lease can do:

- A lease's `adb` is scoped to its serial and refuses every `emu`; the screen and the input use the emulator's target aimed at the serial; a tunnel refuses the `emulator` kind (`supportsEmulatorPort` false). `baseline save` is refused before the lease ends (`saveRefusal`), and a lease request takes no image tag.
- A device is `running` only when its container runs and its serial is a `device`; one that dropped off is connected again in the listing, and `offline` is `transitioning`.

The record:

- `redroid_device_data` (`device-data.ts`) is read and written through the Android device-data table, which reads both of its tables. A crash between `docker create` and the registry's write leaves a labelled container with no row: an orphan.
- `listManaged` returns `image` and `imageId` empty: the registry's own row holds them.

## Known gaps

- **A container's data is not wiped between leases:** each lease has its own container, removed at its end, so the next one starts from the image. A `shutdown` that stops without removing keeps `/data` until `destroy`.
- **A port a program takes between the probe and `docker start`** fails the boot (`port is already allocated`); the lease fails and the next one picks another port.
