# Platform driver

Does: the one driver of a platform over its backend modules ([ADR 0131](../../../docs/internal/adr/0131-every-backend-of-a-platform-is-one-module-behind-one-contract-phones-included.md)): it loads them, routes every verb to the backend that owns it, and merges what they list.
Flows: [device selection](../../../docs/internal/flows/device-selection.md), [drivers](../AGENTS.md).

## Rules

- It names no backend and never compares an id with a name. The default backend is the one definition with `default`; a component is the backend's whose definition owns its id, else the default's; a source is the backend whose `sources.owns` says so; a device is its record's `backend`, else the default's.
- Loading: the listed virtual backends start in the operator's order under `BackendSupervisor`; a backend with only a physical part always starts and is never listed; a backend a record names loads drained when it is not listed; the default backend is loaded at every moment, running or else drained, also while it is listed and rejected, when it serves only components, warnings and estimates and its devices are unreadable.
- A drained backend serves the verbs of the devices it made and makes none. A backend that stops between two checks takes its verb to `BackendNotRunningError` and is out of service from that call on.
- A listing that fails (not an engine that stopped) is named unreadable with a warning; when every loaded backend's listing fails, `listManaged` rejects with the first failure. Unreadable is never gone.
- A call to a backend with an engine (it has `check`) answers `BackendNotRunningError` unless the engine said something about the component itself; the default backend's own calls are made as they are.
- The driver, not a backend, writes the backend's id on a spec, a provisioned device and a listed device.
- `testing.ts` is test-only: `testBackendModule` is a backend of its own table, on either platform, over `FakeDriver`.

## Known gaps

- **A physical device carries no backend id yet** (#2709): a phone goes to the platform's first physical backend, and `listPresentPhysical` asks only that one.
