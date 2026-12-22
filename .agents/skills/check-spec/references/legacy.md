# Existing table designs

- `design <lens>`: a feature whose tasks are not written. Its design is
  its Behaviours, Stored state, Interfaces and Existing code tables, with
  the ADRs it names (one at _Proposed_ is part of the design, not an
  authority). Run the one lens named, or all three for `all`.
- `tasks`: a feature with its open sub-issues, after the design passed.

## Read

`gh issue view <N> --json number,title,labels,body`, and for `tasks` each
open sub-issue's body. Never the comment thread. Then the code each row
rests on, the manual of each module on the way, and the rule files and
ADRs the spec names; another tool's code at the version `toolchain.md`
names under "Other tools' source". Search; do not read around. Budget:
about 60 file reads or searches. A question you cannot settle within it is
a finding.

`.agents/scripts/spec-lint.mjs` has passed the body: do not re-check ids,
section order, that a `path:line` exists, Depends on against Used by or
its `because:`, protocol bumps, Done when commands, or task size; nor
that a Seam cell has `reached: <n>/<n>`, a Cases cell `today: <result>`,
a Completion condition its row ids, an Existing code search its hit
counts, or that an Interfaces row's Shown on cell is filled and its row
ids exist. Check the substance against the source. Flag evidence that cannot support the claim.

## Lenses (`design`)

- **build.** For every row: open the entry point, the functions that must
  change, and each thing the row needs from today's code (a function, a
  field, an event, a hook, an error code, a table, a state transition,
  another tool's reply). A thing that is missing, works differently, or
  cannot do what the row says is a finding. So is a cited line that does
  not show what the row claims, and a seam that cannot see its Behaviours
  row (a fake that lacks what the row needs, a result checked on an
  internal callback), and a case whose starting state the helper the seam
  names cannot reach: follow that helper, and name the line that stops it.
  So is a row whose outcome depends on what another tool, the OS or a
  runtime does and that cites no command and output showing it; name the
  answer that would break the row. A bound a row takes from a measurement is a finding
  when the runs it names did not go through the path the row describes,
  were fewer than three a side, or leave the bound inside a side's range.
- **handoffs.** For every row one task provides and another uses: can each
  side be built from the row alone, without reading the other's code? Do
  two rows, a row and an ADR, or a row and an Example say one thing two
  ways? Is every refusal, printed line and failure a caller can see in
  Stored state and Interfaces a case of a Behaviours row? Does a
  Completion condition have no row that delivers it?
- **break.** Search for every existing reader and writer of each Stored
  state row and each code path the feature changes; one the Existing code
  table lacks, or gives the wrong effect, is a finding. Check each call
  that can hang for a time limit, each state for what a restart mid-step
  leaves, each value sent to another module, process or tool against the
  line that accepts it. For each Interfaces row with a Shown on cell, search
  every printer, serializer and relay of the type, field or message it adds
  (CLI text and `--json`, each event, each operation's answer, the gateway,
  the console, each docs page): one the cell lacks is a finding, and so is
  a path that takes the value from elsewhere than the row says (the request
  where the driver resolves it). Then write the five most likely reasons this
  feature breaks in its first week; each one no row answers is a finding.

## `tasks`

The design is settled; check only what the tasks add.

- A task that states a design detail no parent row holds, or states a row
  differently.
- A Done when line or Completion condition no reviewer could check.
- Modules touched that a search for the task's symbols contradicts: a file
  missing, or one too many. Quote the search.
- Two tasks that change the same function or lines, or both trip a
  project check in `toolchain.md`, with neither under the other's Depends
  on; the open tasks of other features too
  (`gh issue list --search 'label:task:draft,task:ready' --json number,title,body`).
