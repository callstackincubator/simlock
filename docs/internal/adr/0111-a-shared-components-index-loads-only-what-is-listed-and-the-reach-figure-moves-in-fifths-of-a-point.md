# 0111. A shared component's index loads only what is listed, and the reach figure moves in fifths of a point

- **Status:** Accepted; narrows 0106 §3 and §5
- **Date:** 2026-12-08
- **Accepted:** by the maintainer on 2026-12-08
- **Issue:** [#2204](https://github.com/callstackincubator/simlock/issues/2204)
- **Narrows:** [ADR 0106](0106-a-widely-imported-index-stays-narrow-and-the-share-of-tests-a-change-reruns-may-not-rise.md)
  §3 (the half-point slack and the one-decimal figure) and §5 (one
  repository test holds three figures; it holds a fourth list)
- **Depends on:** [ADR 0018](0018-leasing-is-one-module-and-every-module-is-entered-through-its-index.md)
  §3 (every module is entered through its `index.ts`) and ADR 0106 §4
  (a listed figure grows only in plain sight)

## Context

ADR 0106 §3 records one figure, the mean share of test files a change to
one code file reruns, to one decimal, and fails a change that moves it
more than half a point. Read over the 120 commits on `main` before
cc3a7f4ff, the figure moves little with ordinary work:

```
per-commit change in the figure: median 0.00, 90th percentile 0.06, 95th 0.09
changes that raised it by more than 0.1: 4 of 120
```

One of those four was a regression nobody saw. 5aaca10cc (the handover
lease) made `src/core/config.ts` load the auth strategies to default a
config key, which put `src/auth/strategies/handover` behind `core`'s
index and raised the figure by 0.24. It passed: the slack was 0.5. A
spike that took the edge out again (#2204) measured −0.36 at today's
code. Half a point is about the gain of a whole refactor, so a single
change can give one back unnoticed.

The figure says that reach moved, not where. What did move in 5aaca10cc
is visible one level down: the set of other components a component's
`index.ts` loads at run time. For the 19 components that more than one
other component imports, that set changed in 2 of the 120 commits:

| Commit    | Change                                          | The set that grew                              |
| --------- | ----------------------------------------------- | ---------------------------------------------- |
| 5aaca10cc | feat(auth): a lease owner hands a lease over    | `src/core` gained `src/auth/strategies/handover` |
| f0fb96e87 | refactor(ports): one directory per family       | `src/core` and `src/admin` gained the families |

An import that drags a feature behind a shared component is the shape
every regression of this kind takes: a default argument, a re-export
for convenience, an error class defined next to its implementation.
`src/ports/filesystem` loads `src/ports/process` today for one default;
the spike that injected it instead measured −0.23.

## Decision

### 1. The reach figure is recorded to two decimals and may move a fifth of a point

The figure of ADR 0106 §3 is computed and recorded to two decimals. A
change that raises it more than 0.2 above the recorded figure fails; a
change that leaves it more than 0.2 below lowers the recorded figure in
the same change. Replayed over the same 120 commits, this asks 6 of them
to edit the recorded figure (4 raises, 2 lowers), where half a point
asked 3.

### 2. A shared component's index loads only the components listed for it

A component that more than one other component imports at run time is
shared. For each shared component, the repository lists the other
components its `index.ts` loads at run time: every component with a code
file in the closure of the index's runtime edges, other than the
component itself and the components nested in it. A file under `src/`
outside any component counts as its top-level directory (`src/daemon`).
A shared component that loads none needs no entry.

A change that makes a shared index load a component not listed for it
fails, and the message names both. The change cuts the edge, or adds the
component to the list, so the growth is a line in the diff (ADR 0106
§4). A listed component the index no longer loads leaves the list in the
same change, and so does the entry of a component no longer shared.

### 3. The repository test of ADR 0106 §5 holds both

The list of §2 sits beside the others in `.structure-known.json`, and
`src/structure.repo.test.ts` reads it from the same runtime graph. Like
the figures of ADR 0106, it runs in the push hook and in CI.

## Consequences

- The handover regression would have failed its push twice: once for
  the figure (+0.24) and once for the list, naming `src/core` and
  `src/auth/strategies/handover`.
- A change that adds an import to a shared component may have to add a
  line to `.structure-known.json`. On the history read above, that is one
  change in sixty, and the line says what the change made every test of
  that component load.
- A split of a shared component (#2204) edits the lists of everything
  that loads it, since the set names components. That is a refactor's
  diff, not an ordinary change's.
- Two open PRs that both move the figure conflict on one line of
  `.structure-known.json`; the second rebases and records the new value.
- Neither rule lowers reach by itself. They stop the gains of a split
  from leaking back one import at a time.

## Alternatives considered

- **Comparing a change against its merge base, not a recorded figure.**
  It measures exactly what one change did and never conflicts, but it
  needs the base's files in every run (a shallow CI checkout has none),
  makes the push hook depend on how fresh `origin/main` is, and leaves no
  figure in the repository for a reader. Rejected; ADR 0106 §5's
  recorded figures stay.
- **A limit on the number of files or components an index loads.** It
  fails without saying which import to cut, and a count misses an edge
  that swaps one component for another. Rejected for the list.
- **Lists for every component, not only shared ones.** 55 entries naming
  about 350 components, where the 13 shared components that load anything
  name 71 and catch the same history.
  A component one other imports costs only that importer's tests.
  Rejected.
- **A slack of 0.1.** It asks 9 of the 120 commits to edit the figure,
  mostly for new test files, which lower the mean by 0.03 each. Rejected
  as churn for little more catch.
- **A modularity score over the module graph.** It moves with every new
  file and names no import to change. Rejected.
