# iOS devicectl backend

Does: enrolled USB iPhones and iPads.
Flows: [iOS driver](../../AGENTS.md).

## Rules

- `devicectl` over `device.exec` is an allow-list (`devicectlExecCommand`): what is not on it is refused, and so is every option that names a host path.
