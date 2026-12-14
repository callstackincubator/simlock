# Android Redroid backend

Does: Android devices that are Redroid containers on the operator's Docker engine.
Flows: [Android driver](../AGENTS.md).

## Rules

- A container is Simlock's by its `simlock.instance` label, never its name or serial (ADR 0102 §7, safety rules 1, 7 and 8).
- `adb connect` exits 0 when it is refused and prints `failed to connect`, so its text decides; a restarted container is `offline` until connected again.
- A crash between `docker create` and the registry's write leaves an orphan container.
- Only a first boot (`purpose: "prepare"`) that fails removes its container; a recovery boot that fails leaves it stopped, with its `/data` (safety rule 2).
