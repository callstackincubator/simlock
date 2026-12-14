# 0120. An Android source keeps the graphics it was made under, and the host GPU is the default where a trial boot finds it

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-13
- **Accepted:** by the maintainer on 2026-12-13
- **Issue:** [#2309](https://github.com/callstackincubator/simlock/issues/2309) (request [#2296](https://github.com/callstackincubator/simlock/issues/2296)); shared with [#2308](https://github.com/callstackincubator/simlock/issues/2308)
- **Narrows:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md)
  §3 (a source whose launch graphics differ from the driver's is no longer
  stale for that reason alone: §3 below says which are remade)
- **Depends on:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md)
  (every virtual device is a copy of a source) and
  [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  (a seed is settled and replaced by its settled copy)

## Context

Headless, under `android.emulator.gpu: auto`, the emulator renders in
software, and one emulator whose screen changes keeps about eight cores
busy on an M1 Pro; on the host GPU it takes under one (#2296). The
emulator's own `auto` checks the host GPU only when it has a window, and
the `auto-no-window` mode its source names is refused by emulators
36.5.11 and 37.3.10 ("Selected GPU option 'auto-no-window' is not valid, switching to 'auto'
mode"). A snapshot loads only under the renderer it was saved with.

Today a source's hash takes `headless` and `gpu` only when they differ
from the driver's defaults, so changing a default changes no hash: a seed
made under the old default is kept and every copy of it cold-boots. And
every boot uses the driver's one set of flags, so a baseline made under
other settings is either stale (refused) or cold-booted.

## Decision

1. **A source records its graphics, and each copy carries the record.**
   The `headless` and `gpu` a source was made under are written into its
   AVD's `config.ini` under Simlock's own keys, so copying the AVD copies
   them. Every emulator start reads them from the AVD it boots, not from
   the driver's configuration. The stale-check hash always names them.
2. **A source made before this decision** has no record. Its graphics are
   the ones its stored hash was made under: a hash that names none means
   the defaults of that time, a window and `gpu: auto`, never today's
   defaults.
3. **A seed is remade when its graphics differ from what the driver wants
   now; a baseline is not.** A baseline keeps booting under its own
   graphics, since only its owner can make it again. A baseline saved now
   takes the graphics the driver wants now. With no answer yet (decision
   4) the driver wants none: every seed is stale, so the next make is the
   trial, each baseline is judged by its own record, and a baseline saved
   keeps the graphics of the copy it is saved from.
4. **`host-if-usable` is the default GPU mode.** It is Simlock's own
   value, never passed to the emulator: the driver wants `host` where a
   trial boot found the host GPU usable and `auto` where it found it not
   usable. `host` set by an operator means host with no fallback; `auto`
   keeps meaning the emulator's own choice.
5. **A trial boot gives the answer.** With no answer yet, the next seed
   make starts its first boot under `-gpu host`. The host GPU is usable
   when that boot is ready, the emulator's log says it selected the host
   for GLES, and no adapter it names is a software renderer. When that
   boot exits, runs out of time, is ready but its log names no host
   renderer, or its log shows software rendering, the
   make starts again under `auto`, and "not usable" is recorded once the
   second boot is ready: when both fail, the GPU is not the cause and
   nothing is recorded. Any other failure of the make (an AVD path that
   names another AVD, a held console port, a failed `avdmanager create`,
   an abort) is the make's error: no second make, nothing recorded. One answer serves the whole host. It is kept for
   the emulator version and the `headless` value it was found under.

```mermaid
flowchart TD
  M[seed make, gpu = host-if-usable] --> A{answer for this emulator<br/>version and headless?}
  A -- usable --> H[make under -gpu host]
  A -- not usable --> U[make under auto]
  A -- none --> T[first boot under -gpu host]
  T --> C{ready, and the log<br/>names the host GPU?}
  C -- yes --> R1[record usable, finish the make]
  C -- exits, times out,<br/>no host renderer in the log,<br/>or software log --> R2[make again under auto] --> D{ready?}
  C -- any other failure --> R5[the make fails, nothing recorded]
  D -- yes --> R3[record not usable and why]
  D -- no --> R4[the make fails, nothing recorded]
```

## Consequences

- One stale-check rule serves both default changes (#2308 headless, this
  feature's GPU); shipped in one release, each seed is remade once.
- A baseline saved under software rendering stays usable and renders in
  software until its owner saves it again.
- A host with no usable GPU pays one extra boot per emulator version, up
  to the boot timeout when that boot hangs.
- The trial reads two log lines, seen on macOS with emulators 36.5.11 and
  37.3.10. A release that changes the renderer line reads as "not usable":
  emulators draw as they do today, and `doctor` warns. One that changes
  only the adapter line still reads as usable when the renderer line says
  `host`, and `doctor` stays silent.
- An image that cannot boot on a host GPU found usable with another image
  fails its leases until the operator sets `android.emulator.gpu auto`.

## Rejected

- **Let the emulator decide (`-gpu auto-no-window`)**: refused by 36.5.11 and 37.3.10.
- **A static check of the OS, `/dev/dri` or the display driver**: it
  guesses about hosts nobody measured, and skips the emulator's own check.
- **One answer per image**: a host with no GPU would pay the extra boot,
  and possibly the timeout, again for every image.
- **A column on the source row**: a copy and a saved baseline would each
  need it handed over; the AVD folder already travels with them.
- **Keep the default `auto` and document `host`**: every operator who
  misses the page keeps about eight cores per busy emulator.
- **Mark old baselines stale**: every user loses their Android baselines
  on update without changing anything.
- **Default `host` with a fallback for every `host`**: an operator who
  set `host` would silently get software rendering.
