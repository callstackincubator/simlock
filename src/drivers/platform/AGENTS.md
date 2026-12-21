# Platform driver

Does: a platform's one driver over its backend modules (ADR 0131): loads them, routes each verb to its owner.

## Rules

- It names no backend: the default is the definition with `default`, and a device is its record's `backend`, else the default's.
- The default backend is always loaded, drained while listed and rejected, serving only components, warnings and estimates.
- A failed listing is named unreadable, never gone; if every one fails, `listManaged` rejects.
