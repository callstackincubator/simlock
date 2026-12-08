# Errors

Does: Every error class core throws, so a classifier loads no implementation.

## Rules

- A leaf: it imports only `driver-api` types and values. `daemon/error-code.ts` maps each class to its code, so a moved or renamed class loses its code.
