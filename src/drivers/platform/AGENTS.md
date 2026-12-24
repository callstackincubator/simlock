# Platform driver

Does: a platform's one driver over its backend modules ([ADR 0131](../../../docs/internal/adr/0131-every-backend-of-a-platform-is-one-module-behind-one-contract-phones-included.md)): routes each verb.

## Rules

- It names no backend: the default is the definition with `default`; a device is its record's `backend`, else the default's.
- The default backend always loads: unlisted, it is drained (its devices' verbs only); rejected, it serves components, warnings and estimates only.
- A failed listing is named unreadable, never gone; if all fail, `listManaged` rejects.
