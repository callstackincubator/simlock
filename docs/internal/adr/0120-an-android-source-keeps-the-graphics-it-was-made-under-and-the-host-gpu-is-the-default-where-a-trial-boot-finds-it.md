# 0120. An Android source keeps the graphics it was made under, and the host GPU is the default where a trial boot finds it

- **Status:** Proposed
- **Date:** 2026-12-13
- **Issue:** [#2309](https://github.com/callstackincubator/simlock/issues/2309) (request [#2296](https://github.com/callstackincubator/simlock/issues/2296)); shared with [#2308](https://github.com/callstackincubator/simlock/issues/2308)
- **Narrows:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md)
  §3 (a source whose launch graphics differ from the driver's is no longer
  stale for that reason alone: §2 below says which are remade)
- **Depends on:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md)
  (every virtual device is a copy of a source) and
  [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  (a seed is settled and replaced by its settled copy)

## Context

Headless, under `android.emulator.gpu: auto`, the emulator renders in
software, and one emulator whose screen changes keeps about eight cores
busy on an M1 Pro; on the host GPU it takes under one (#2296). The
emulator's own `auto` checks the host GPU only when it has a window, and
the `auto-no-window` mode its source names is refused by emulator 36.5.11
("Selected GPU option 'auto-no-window' is not valid, switching to 'auto'
mode"). A snapshot loads only under the renderer it was saved with.

Today a source's hash takes `headless` and `gpu` only when they differ
from the driver's defaults, so changing a default changes no hash: a seed
made under the old default is kept and every copy of it cold-boots. And
every boot uses the driver's one set of flags, so a baseline made under
other settings is either stale (refused) or cold-booted.

## Decision

1. **A source records its graphics.** Every Android source row records
   the `headless` and resolved `gpu` it was made under. Every boot of a
   copy of it, and of the source itself during a settle, uses those, not
   the driver's current ones. A source made before this decision has the
   graphics its hash was made under, read once from the hash.
2. **A seed is remade when its graphics differ from what the driver
   wants now; a baseline is not.** A seed whose recorded graphics differ
   from the driver's wanted graphics is stale. A baseline keeps booting
   under its own graphics, since only its owner can remake it.
3. **`host-if-usable` is the default GPU mode.** It is Simlock's own
   value, never passed to the emulator. The driver resolves it per host:
   `host` while the host's answer is "usable", else `auto`. `host` set by
   an operator means host with no fallback; `auto` keeps meaning the
   emulator's own choice.
4. **A trial boot gives the answer.** With no answer for the current
   emulator version, the next seed make boots its first boot under
   `-gpu host`. The host is usable when that boot is ready and the
   emulator's log names `gles_mode_selected:host`. Anything else (an
   exit, a timeout, another mode, no such line) records "not usable" with
   the reason, and the make starts again under `auto`. The answer is kept
   until the emulator version changes.

```mermaid
flowchart TD
  M[seed make, gpu = host-if-usable] --> A{answer for this emulator version?}
  A -- usable --> H[make under -gpu host]
  A -- not usable --> U[make under auto]
  A -- none --> T[first boot under -gpu host]
  T --> C{ready and log says gles_mode_selected:host?}
  C -- yes --> R1[record usable] --> H2[finish the make under host]
  C -- no --> R2[record not usable + reason] --> U
```

## Consequences

- One stale-check rule serves both default changes (#2308 headless, this
  feature's GPU); shipped in one release, each seed is remade once.
- A baseline saved under software rendering stays usable and renders in
  software until its owner saves it again.
- A host with no usable GPU pays one failed boot per emulator version.
- The trial rests on a log line of emulator 36.5.11 on macOS; a release
  that changes it reads as "not usable", which is today's behaviour.

## Rejected

- **Let the emulator decide (`-gpu auto-no-window`)**: refused by 36.5.11.
- **A static check of the OS, `/dev/dri` or the display driver**: it
  guesses about hosts nobody measured, and skips the emulator's own check.
- **Keep the default `auto` and document `host`**: every operator who
  misses the page keeps about eight cores per busy emulator.
- **Mark old baselines stale**: every user loses their Android baselines
  on update without changing anything.
- **Default `host` with a fallback for every `host`**: an operator who
  set `host` would silently get software rendering.
