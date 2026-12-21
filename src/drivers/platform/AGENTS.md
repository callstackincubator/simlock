# Platform driver

Does: a platform's one driver over its backend modules (ADR 0131): loads them, routes each verb to its owner.

## Rules

- It names no backend: the default is the definition with `default`, and a device is its record's `backend`, else the default's.
- The default backend is always loaded. Unlisted, it is drained: it makes no device and serves the verbs of the devices it made. Listed and rejected, it serves components, warnings and estimates only, and its devices are unreadable.
- A failed listing is named unreadable, never gone; if every one fails, `listManaged` rejects.
