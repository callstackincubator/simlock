# Driver API

Does: the contract every driver implements and core and leasing call — the `Driver` interface, the device records, the errors a driver throws, and, in `io/`, the wire of a device's live channels (screen frames, input messages, device TCP).

## Rules

- It imports ports, `shared`, the contract and the bus for types, and never core, leasing or the drivers (dependency rule `driver-api-not-core`). Core's own errors (the installer's, baselines', the seed settler's) live in `core/core-errors.ts`, not here.
- `device.ts` holds the device record and spec types the registry stores and a driver reads; the state machine and the matching rules stay in `core/domain.ts`.
- `io/` is a child component because the `Driver` interface names its types and they take a `DriverDevice`: a sibling would be a type loop. `driver.ts` imports `io` only through its index; `io` files may import `driver.ts` for types.
- `testing.ts` (`FakeDriver`, `fakeDeviceDataTable`, `driverContract`, `describeDeviceDataTable`) and `io/testing.ts` (`FakeDeviceTcp`, `FakeInputFactory`) are test-only entries.
- An error's `name` and fields are what `classifyError` (`src/daemon/error-code.ts`) and the HTTP table read: renaming one changes its code on the wire.
