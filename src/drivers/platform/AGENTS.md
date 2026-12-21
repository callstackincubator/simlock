# Platform driver

Does: a platform's one driver over its backend modules (ADR 0131): loads them, routes each verb.

## Rules

- It names no backend: the default is the definition with `default`; a device is its record's `backend`, else the default's.
- The default backend is always loaded: drained when unlisted (no new devices; it serves its devices' verbs), and when listed and rejected it serves components, warnings and estimates only.
- A failed listing is named unreadable, never gone; if every one fails, `listManaged` rejects.
