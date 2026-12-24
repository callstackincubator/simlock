# 0133. simslim slims the iOS simulators, and ships inside Simlock

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-21
- **Issue:** [#2703](https://github.com/callstackincubator/simlock/issues/2703).
  Commands, limits, messages and cases are in the feature.
- **Supersedes:** [ADR 0060](0060-ios-slim-writes-launchd-overrides-while-the-simulator-is-shut-down.md).
  What stays of it is restated in §2 and §5.
- **Narrows:** [ADR 0007](0007-a-lease-request-chooses-the-device-mode.md) §8
  (an uncertain pass reports `full` when a write failed too);
  [ADR 0066](0066-a-slim-lease-may-keep-named-categories-running.md)
  §2 (who writes and checks the list) and §6 (there is no copied list);
  [ADR 0082](0082-a-worker-may-serve-only-some-ios-device-modes.md) §1 (a
  worker also stops serving `slim` when simslim cannot run) and §4 (a
  request with no mode goes only to a worker that serves its own default);
  [ADR 0083](0083-a-worker-may-turn-single-slim-services-on-or-off-beside-its-categories.md)
  §1 (the names of the settings), §2 (`exclude` no longer wins over simslim),
  §3 (an `exclude` service is not checked) and §5 (no record is kept);
  [ADR 0105](0105-a-slim-lease-may-name-the-features-it-needs.md) §1 and §3
  (simslim, not the driver, knows the services of a feature).
- **Exception:** events rule 6, for `device.slimmed` (§7).

## Context

Simlock slims iOS simulators with a TypeScript copy of simslim: its
service lists, the settings file written before the boot, the check after
it. ADR 0060 chose that because simslim did its own two boots, which
Simlock's boot retry, deadline and sandbox do not allow.

Two things changed:

- The copy goes stale. simslim had 21 releases in six months. On
  2026-12-21 `--needs widgets` left off a service simslim had since added
  to that feature.
- simslim now writes the same file before the boot. We proposed
  `on --no-boot` (MobAI-App/simslim#93), which writes it and leaves the
  boot to the caller. Run by hand on iOS 18.5 and 27.2, with and without
  the sandbox's environment, a simulator prepared so came up slim after
  one boot.

```mermaid
flowchart LR
  subgraph Before
    D1[iOS driver] --> L1[copied lists] --> F1[settings file]
    D1 --> R1[own check]
  end
  subgraph After
    D2[iOS simulator backend] --> M[src/simslim] --> P[shipped simslim] --> F2[settings file]
  end
```

## Decision

1. **simslim does the slimming.** Simlock runs its command-line tool and
   holds no list of services. One module, `src/simslim/`, runs it and
   reads its answers. The iOS simulator backend states what it needs, and
   the daemon hands the module over.
2. **Simlock boots, simslim does not.** simslim writes to the shut-down
   simulator, Simlock boots it once, simslim checks it. A simulator that
   does not come up as asked is judged by ADR 0060's table, with one row
   changed: `full` when the check disagrees, `slim` when only the check
   gives no answer, `full` when a write failed too, since then nothing
   confirms the simulator is slim. Such a simulator may still be slim from
   an earlier boot, which its lease is not told; it stays in the slim pool
   and never serves a full lease. The boot fails when the lease asked for a
   service that is off or cannot be checked. A recovery boot runs
   neither.
3. **One tested version ships in the package.** Its licence and those of
   the libraries inside it are beside it. Nothing is downloaded, and no
   setting names another copy. Until simslim releases `on --no-boot`, that
   version is upstream's 0.18.0 tag plus our pull request as one patch,
   kept beside the programs and built by us for both processors. Its
   version says so (`0.18.0-simlock.1`), so it never passes for upstream's.
   Once simslim releases the change, its Apple silicon program ships byte
   for byte and the patch goes. Upstream has no Intel program, so we go on
   building that one from its tag. The vendoring rule that a program is
   upstream's own bytes gets an exception for what we build, because the
   build gives the same bytes each time and anyone can repeat it.

   *Done on 2026-12-24 (#2727): simslim 0.19.0 has `on --no-boot`, and that
   release is what ships. The patch and the `-simlock` version are gone. What
   this record says of a patch, here and below, is how it was until then.*
4. **A worker whose simslim cannot run does not serve `slim`.** It is
   checked once, when the daemon starts. The daemon starts all the same,
   `simlock doctor` says why, and a lease that would be slim is refused
   `MODE_UNAVAILABLE`. It is never quietly given a full simulator. The
   worker's default mode stays what the operator set, so a gateway sends a
   request with no mode only to a worker that serves its own default.
5. **Simlock touches the settings file in two cases only.** Before simslim
   runs, it sets the entries simslim does not manage to what
   `ios.slim.exclude` says. After it deletes a simulator, it removes the
   folder, which neither `simctl` nor simslim does. Where simslim keeps a
   service on, `exclude` does not turn it off.
6. **The settings take simslim's names.** `ios.slim.except` names the
   categories left on and `ios.slim.keep` the services left on. ADR 0132's
   migrations carry `categories` and `include` over.
7. **`device.slimmed` names the simslim version** and loses `labelCount`,
   `signature` and `unknownLabels`. The exception to additive-only is taken
   once: nothing in Simlock reads them, and they describe lists Simlock no
   longer has.

## Consequences

- An update of simslim is a new program, a checksum and a release note. A
  category it adds is turned off on every slim worker, unless `except`
  names it.
- The names `--needs` takes stay in the contract (ADR 0105 §1), so a
  simslim that changes them still bumps the protocol.
- The package grows by about 9 MB compressed, on Linux too.
- `exclude` can no longer turn off `assistantd`, `gamed` or `sharingd`, nor
  one service of a category left on. `simlock doctor` names such entries.
- A new iOS on which slimming stops working gives `full` simulators and a
  log line, as before.
- A fix to slimming waits for a simslim release, or joins the patch.
- If simslim refuses the change, the patch is reapplied at every update.
  If it takes it in another form, only `src/simslim/` changes.

## Alternatives

- **Keep the copy and re-sync it.** Every re-sync is a task, and the one
  above was missed.
- **simslim's Go library.** Needs a program of our own around it, which
  is what the command-line tool already is.
- **Let simslim boot.** It boots with its own limits and without the
  sandbox's environment, so Simlock would lose its deadline and its
  sandbox check.
- **`simslim auto`.** Starts services when an app needs them. It fails in
  the sandbox today and changes what `--needs` means. Left for a feature
  of its own.
- **Wait for simslim to release the change.** The first plan. It ties the
  feature to someone else's schedule, and the patch is one flag.
- **Build from the branch of our fork.** A branch can move or go. A tag
  and a patch in this repository can always be built again.
- **Ask the operator to install simslim.** Then every version has to work,
  or a check has to refuse some; a shipped one always matches.
- **An optional module with its own switch.** `ios.modes` already turns
  slim off, and modules start after the drivers that would need this one.
- **Refuse the lease when the check disagrees.** Offered; the maintainer
  chose to keep granting `full` with a log line.
- **One file for both processors.** It would match no checksum of
  upstream's.
