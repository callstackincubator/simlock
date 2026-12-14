# Android Redroid backend

Does: Android devices that are Redroid containers on the operator's Docker engine.
Flows: [Android driver](../AGENTS.md).

## Rules

- A container is Simlock's by its `simlock.instance` label, never its name or serial (ADR 0102 §7, safety rules 1, 7 and 8).
- `adb connect` exits 0 when it is refused and prints `failed to connect`, so its text decides; a restarted container is `offline` until connected again.
- A crash between `docker create` and the registry's write leaves an orphan container.
- A Redroid component's receipt is the image id: an image already on the engine is never pulled again and gets no record, and remove refuses an image whose id is not the recorded one (ADR 0010 §5).
- Doctor's Redroid checks join `androidPrerequisites` only when the worker lists `redroid`, and stop at the first engine finding, since binder is read through that engine.
