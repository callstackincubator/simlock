# Driver API

Does: the contract every driver implements and core and leasing call — the `Driver` interface, the device records, the errors a driver throws, and, in `io/`, the wire of a device's live channels (screen frames, input messages, device TCP, the copy into an app's container).

## Rules

- It imports ports, `shared`, the contract and the bus for types, and never core, leasing or the drivers (`driver-api-not-core`). Core's own errors live in `core/errors/`.
- `device.ts` holds the record and spec types; the state machine and matching stay in `core/domain/`.
- `io/` is a child component because the `Driver` interface names its types and they take a `DriverDevice`: a sibling would be a type loop. It is four families (`app-files`, `input`, `screen`, `tcp`), each used by one optional module, with no index above them: an importer, `driver.ts` included, enters a family through its `index.ts`; `io` files may import `driver.ts` for types.
- Each `testing.ts` is test-only.
- `classifyError` (`src/daemon/error-code.ts`) and the HTTP table read an error's `name` and fields: renaming one changes its wire code.
