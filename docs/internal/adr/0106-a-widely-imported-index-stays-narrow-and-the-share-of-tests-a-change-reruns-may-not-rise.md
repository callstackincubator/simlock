# 0106. A widely imported index stays narrow, and the share of tests a change reruns may not rise

- **Status:** Accepted; §3 and §5 narrowed by 0111
- **Date:** 2026-12-06
- **Issue:** [#2147](https://github.com/callstackincubator/simlock/issues/2147)
- **Depends on:** [ADR 0018](0018-leasing-is-one-module-and-every-module-is-entered-through-its-index.md)
  §3 (every module is entered through its `index.ts`) and
  [ADR 0027](0027-dependency-cruiser-checks-every-component-boundary.md)
  §3 (today's breaches are recorded and only shrink). Narrows ADR 0027 §1's
  "holds every rule about which path a file may import" and its rejection of
  a test of our own that walks the imports, for the §2 count and the §3 share
  only; supersedes nothing.

## Context

`pnpm test:changed` runs every test file whose runtime imports reach a
changed file. On 4343d9a5 that is, for one changed code file under
`src/`, `ui/` or `packages/`:

```
777 code files, 818 test files
test files rerun: mean 183 (22%), median 129, 90th percentile 453
weighted by how often each file changed on main in 90 days: 211
a unit test loads a median of 180 code files
```

The graph is not tangled. No file imports in a loop, 9% of the possible
edges between modules exist, and cutting any one file's imports lowers
the mean by 6 at most. The reach comes from three components nearly
everything imports, each through one wide `index.ts`. "Components
importing it" counts the components with a code file that imports a
runtime name from it; a type-only import does not count:

| Component      | Files | Runtime names its index exports | Components importing it | Names an importer uses (median) |
| -------------- | ----- | ------------------------------- | ----------------------- | ------------------------------- |
| `src/core`     | 61    | 151                             | 16                      | 5                               |
| `src/ports`    | 44    | 98                              | 21                      | 2                               |
| `src/contract` | 30    | 213, by `export *`              | 14                      | 5                               |

An import of an index loads every file behind it (ADR 0018 §3), so a file
that wants two names from `ports` loads 44 files and is rerun when any of
them changes. If importers of the three reached only the files that
define what they use, the mean would be 144 and the 90th percentile 333;
that is the most any split of them can give.

Nothing holds any of this today. Lint keeps a component's surface in its
index and forbids loops (ADR 0027); a unit test keeps a file under 1,400
lines (ADR 0063 §3). Neither limits how wide an index is, how many
modules a module imports, or how many tests a change reaches. The cost is
paid on every test run: #2138.

Choosing fewer tests instead does not work. Following only the names an
index re-exports still reaches 249 to 504 of the 558 test files a change
under `src/shared` reruns, and the tests that caught real breakage in
callers sit two to four imports from the changed helper (#2138).

## Decision

### 1. A widely imported index exports at most 25 runtime names

A component whose `index.ts` more than 5 other components import at run
time exports at most 25 runtime names from it. A type costs nothing: it
is erased before a test runs. A component over the limit is split into
components that each do one thing, never by letting an importer reach
past the index (ADR 0018 §3 stands).

### 2. A module that is not a host imports at most 6 modules

A top-level module under `src/` imports at most 6 others at run time.
The hosts, which exist to wire the rest, are exempt by name: `daemon` and
`cli`.

### 3. The share of tests a changed file reruns is recorded and may not rise

One figure is recorded in the repository: the mean share of test files
that a change to one code file reruns, over every code file. A change
that raises the computed figure more than half a point above the
recorded one fails. A change that leaves it more than half a point below
lowers the recorded figure in the same change.

### 4. Today's breaches are listed, and a listed one grows only in plain sight

The components over §1 and the modules over §2 when this lands are
listed with their counts, as ADR 0063 §3 lists files over their length.
A listed entry may not grow past its count. A change that has to grow
one raises the count in the same change, so the growth is a line in the
diff. An entry that is back under its limit leaves the list.

### 5. One repository test holds all three

The figures come from one reading of the runtime import graph: static
imports, re-exports and `import()`, type-only imports left out, the same
edges `vitest --changed` follows. The test runs in the push hook and in
CI. The limits in §1 to §3 bind; the feature (#2147) holds the figures
that follow from them: the list of §4 and the recorded figure of §3.

This narrows ADR 0027 §1 and its Alternatives: the §2 count and the §3
share are not rules about which path a file may import, and the share
cannot be a dependency-cruiser rule at all, since it needs the whole
graph reduced to one figure. The count of §2 reads the same graph, so one
test holds it rather than a second reading in dependency-cruiser. ADR 0027
already runs its cycle check as a unit test for a limit the tool cannot
express (§3). Every rule about which path a file may import stays in
dependency-cruiser.

### 6. `ports` is the first component brought under §1

`src/ports` stops being one component with one index and becomes a
directory of components, as `src/drivers` is, each with its own index
and one family of ports in it. The families and the order are the
feature's.

```mermaid
flowchart LR
  subgraph Before
    A[importer wants a clock] --> I["ports/index.ts<br/>98 names, 44 files"]
  end
  subgraph After
    B[importer wants a clock] --> C["ports/clock/index.ts"]
    D[importer runs a process] --> P["ports/process/index.ts"]
  end
```

`src/contract` is a directory of families too: `operations/`, `protocol/`
and `catalog/` each have an index, and an importer takes only the family
it needs (#2210). The contract index lists 153 runtime names instead of 216.

## Consequences

- A change to a `ports` file reruns fewer test files than the 555 or so
  it reruns today, once importers name the family they use: about 150 to
  230 for a family `core` does not import, about 440 to 490 for one it
  does, since nearly 490 tests load `core` and whatever it imports.
  Weighted by the 180 changes to `ports` files on main in 90 days, about
  320. These are estimates from the import graph, not measured runs.
- `core` and `contract` start on the list of §4. Bringing them under the
  limit is later work; this decision only stops them growing unseen.
- `gateway` (9 modules) and `mcp` (7) start on the list of §4.
- A new port, a new export of a shared component or a new import between
  modules can fail the push. The message names the limit and the count.
- The figure of §3 moves a little with ordinary changes; the half point
  is there so that only a real shift fails.
- The rules do not lower the reach by themselves. Each split does.

## Alternatives considered

- **A limit on lines per component.** Lines are not what a test loads:
  `drivers/android` is 8,600 lines and one component imports it. A line
  limit is also met by cutting a component in two halves that still
  import each other. Rejected.
- **A tighter limit on lines per file.** No code file is over 1,400
  lines and no test file over 2,500 (ADR 0063 §3), and the median is
  110. Splitting a file inside its component changes nothing in the
  graph. Rejected.
- **Importers name the file, past the index.** It gives the same graph
  with no split, and gives up the one surface per component that ADR
  0018 §3 decided. Rejected.
- **A limit on what one test may load.** 304 of 779 unit tests load over
  200 code files, mostly `core`, `ports` and `contract` themselves
  through `src/core/testing.ts`. It is a symptom of the wide base.
  Rejected for now.
- **Running fewer tests by a smarter choice.** See Context. Rejected.
- **Config out of `core` first.** A change to it would rerun 324 test
  files at best where it reruns 440: `core`'s own registry imports it,
  and 19 files outside `core` use a config name. It also imports
  `capacity` and `warm-pool` for their config types. Rejected as the first
  split.
