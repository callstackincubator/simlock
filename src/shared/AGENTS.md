# Shared

Does: small pure helpers two or more components use, in five families.

## Rules

- A helper goes in only if it is pure (no I/O, no clock, no state), imports nothing (no component, package or Node module; dependency rule `shared-imports-nothing`), and is used by two or more components. Anything else lives in the module that owns it.
- `errorMessage` is the one error-message unwrap; the copy check in `src/lint-rules.test.ts` refuses another.

Families:

- `src/shared/` holds one directory per family: `error-message`, `failure-message`, `loopback-host`, `stable-error` and `validation`. Each has an index file, the only file another component imports, and its tests sit beside it. There is no index above the families: a file names the family that holds what it uses, so a change to one family reruns only the tests that load it.
- A family imports no component, package or Node module (dependency rule `shared-imports-nothing`).
