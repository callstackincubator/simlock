# Driver registry

Does: lists each driver's config section (`driverConfigEntries`): the keys a driver reads under `ios.*` or `android.*`, with their validators and defaults. Also every backend's `BackendDefinition`, a phone backend's too (`backendDefinitions`, `backendDefinitionsOf`); only one with a virtual part may be listed in `virtualDevices`.

## Rules

- A new driver adds its entry here.
- A new driver setting is a key in that driver's definition file (type, validator, default) and the code that reads it. Nothing in core, the contract or the daemon changes (ADR 0065).
- A new `drivers.<platform>.*` key with a default also returns it from `settingDefaults`, or `config get` refuses the key while it is unset.
- An entry is a driver's definition file, which loads no driver code (dependency rule `definition-is-light`): the daemon and the CLI both read this list, so both load a config with the same keys.
