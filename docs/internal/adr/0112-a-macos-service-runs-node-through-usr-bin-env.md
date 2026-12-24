# 0112. A macOS service runs Node through `/usr/bin/env`

- **Status:** Superseded by 0138, except for a build without the launcher
- **Date:** 2026-12-09
- **Accepted:** by the maintainer on 2026-12-09
- **Issue:** [#2015](https://github.com/callstackincubator/simlock/issues/2015)
  (from request [#2008](https://github.com/callstackincubator/simlock/issues/2008))
- **Narrows:** [ADR 0041](0041-the-daemon-can-run-under-the-users-service-manager.md)
  §3 (the service runs the absolute Node path), on macOS only

## Context

`simlock daemon install` on macOS writes a LaunchAgent whose program is
the absolute Node binary of the CLI that ran it (ADR 0041 §3). After a
Node upgrade the operator runs install again, which names a new binary.

macOS's Background Task Management keeps one "background item" per
LaunchAgent, and decides from the program it runs whether a rewritten
plist is still the same item. A new item posts a "Background Items
Added" alert that stays until someone dismisses it. On a shared agent Mac
nobody sits at the screen, so the alerts pile up.

Measured with a throwaway LaunchAgent (each step: `bootout`, replace the
plist, `bootstrap`, then read `backgroundtaskmanagementd`'s log), on
macOS 26.6.1 and 27.0.1; the runs are in the feature's Facts:

| The plist runs | What changed | 26.6.1 | 27.0.1 |
| --- | --- | --- | --- |
| Node signed by the Node.js Foundation | Node path | same item | same item |
| Node signed ad hoc (Homebrew) | Node path, another build | new item | not measured |
| `/usr/bin/env <node> <main.js>` | Node path, signed or ad hoc | same item | same item (signed) |
| an unsigned launcher script | its contents | new item | new item |
| any of these | the kind of program | new item, once | new item, once |

The item's name is the program's file name: `node`, `env` or `launcher`.

```mermaid
flowchart LR
  subgraph Before
    I1[daemon install] --> P1["plist: &lt;node&gt; main.js"]
    P1 --> B1{same Node binary identity?}
    B1 -- signed Node --> S1[same item]
    B1 -- ad hoc Node --> N1[new item + alert]
  end
  subgraph After
    I2[daemon install] --> P2["plist: /usr/bin/env &lt;node&gt; main.js"]
    P2 --> S2[same item, named env]
  end
```

## Decision

1. **On macOS the plist runs `/usr/bin/env`, then the absolute Node path,
   the absolute `main.js` path and `--gateway` for a gateway.** Node and
   `main.js` are the same paths ADR 0041 §3 names; only the program in
   front of them changes. `/usr/bin/env` is part of macOS and signed by
   Apple, so the item stays the same when the Node path changes, whoever
   signed Node. `env` execs Node in the same process, so launchd's stop,
   restart and `ExitTimeOut` reach Node as before.
2. **A Node path that holds `=` is written as today, without `env`.**
   `env` reads an argument with `=` as a variable to set, not as the
   program, and `--` does not change that on macOS.
3. **The broken check reads both shapes.** A plist whose program is
   `/usr/bin/env` has its Node and `main.js` paths after it; any other
   plist has them first, as earlier versions wrote them. `daemon status`,
   `doctor` and the start notice report a missing one as today (ADR 0041
   §9).
4. **Nothing rewrites an installed plist.** An existing install takes the
   new shape the next time the operator runs `daemon install`, which
   gives one new item, once.
5. **systemd and Task Scheduler are unchanged.** Neither posts an alert
   when the program changes.

The plist shape, the cases and the tests are in the feature's design
tables (#2015).

## Consequences

- A Node upgrade still needs `simlock daemon install` again, as ADR 0041's
  Consequences say; it no longer adds a background item on macOS.
- System Settings → General → Login Items lists the service as `env`,
  not `node`. The docs say so.
- The plist no longer starts with the binary the auto-start spawner runs,
  so the service and a spawned daemon differ in their first argument.
  Nothing compares them.
- If a later macOS keys items on arguments too, the alert comes back on
  upgrade. That is no worse than today.

## Alternatives considered

- **A launcher script at a fixed path, `$SIMLOCK_HOME/bin/simlock-<role>`**
  (the request's suggestion). Rejected: a changed script is a new item on
  both measured versions, and launchd would run a file the user can
  write.
- **A `--node <path>` flag or a variable naming a stable Node.** Rejected:
  new public surface every operator must know about, and a version
  manager's shim is an unsigned script, which is the launcher's case.
  A symlink does not help: Node resolves it in `process.execPath`.
- **Keep the direct Node path and document it.** A Node signed by the
  Node.js Foundation already keeps its item. Rejected: a Homebrew Node,
  signed ad hoc, still adds an item on every upgrade.
- **A signed helper binary, or an app bundle with
  `AssociatedBundleIdentifiers`.** Rejected: needs a Developer ID,
  notarization and per-architecture builds in an npm package.
- **`/bin/sh -c`.** Not measured, and needs quoting. Rejected for `env`,
  which is measured and takes plain arguments.
