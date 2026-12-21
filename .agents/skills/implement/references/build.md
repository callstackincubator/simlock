# Mode `build`: one use case at a time

**A bug is fixed for its reporter.** Start with the reported input and the
next operation the user needs. If there is no prior triage on an approved
bug, reproduce it, identify the cause and inspect sibling callers yourself.
If triage exists, every Cases line the triage report
marks `pinned:` is a row of the triage test, and every site its Same
cause elsewhere marks `in this fix` is part of the fix: one that the
triage test misses needs proof. Extend the reproduction where possible.
A message the fix adds or changes that tells the user what to run is tested by running that
command with the values the code puts in it (testing rule 8). Where the
bug or its fix turns on how a real tool spells or shapes what it prints,
the test reads that value from `src/drivers/recordings/`, never a typed
copy (testing rule 9). The report
is a snapshot: where one exists run `git log --oneline <its
Commit>..HEAD -- <the files it names>`, and read each commit listed. One
that changed what the Simplest fix or a `## Decision` rests on is a `spec
needs`, never an assumption that things are "as today".

**Plan by user action.** Group Tests lines by starting state, action and
observable result. Start with the journey crossing the most real layers.
Keep distinct failures independently diagnosable.

Ask what the simplest wrong implementation could do and still pass. Check
the effect that distinguishes it. For a feature, try the owner's consumer
on the base before editing. Replay it when components meet. When blocked,
use a known-good recording to isolate downstream failures, then replace
temporary substitutes with the real Simlock collaborators before acceptance.

1. **Find the gap.** Apply `write-tests` to each journey. Cite the
   scenario and distinguishing assertion for each line. A triage
   reproduction is already the first red. Keep every specified case,
   strict-area protection and regression. Unproven requirements stay open.
2. **Red for missing behaviour.** Keep the failing observation; commit
   the scenario with its fix. Add minimal typed stubs only to compile.
   The first failure may hide later ones: check each effect during audit.
3. **Green.** Implement the general behaviour for that journey. Run its
   tests and the affected earlier ones. Commit the change as
   `<type>(<scope>): <what now works> (#<N>)`. Shared logic may satisfy
   other lines too. Check them before starting another cycle. Never
   weaken an earlier assertion to pass. A conflict with the spec goes
   under `open` as `spec needs: <line>`.

For `flow: journey`, audit your own work before handoff: check sibling
sites, error paths, changed assumptions, affected documentation and strict
coverage. Run relevant contract tests, including on a docs-only change.
Report the last actual observation and the next missing result instead of
cycle counts. For legacy assignments retain the cumulative Tests ratios.
Record the scenario and relevant assertion for each line in the PR's
Done when evidence. Keep the mapping when several lines share a test.

After the first green change, push and open the draft PR:

```bash
git push -u origin <kind>/<N>
gh pr create --draft --base <base, or main> --title "<type>(<scope>): <summary>" --body-file <scratch>/pr-<N>.md
```

An intermediate push may use `LEFTHOOK_EXCLUDE=fallow` while a later
cycle still has to connect the code. The final push runs every hook. With a
`base` argument (a task stacked on its feature's last reviewed PR), the PR
targets that branch. The PR body, in this order: `Closes #<N>`; a
`### Status` section the orchestrator keeps current; the Done when lines
as an unchecked list, in the issue's words; `## Assumptions` ("none", or one `- Assumption:` line
per gap); the line `*Written by an agent.*`. Keep it current as you go.

- Never wait on CI. Run `node .agents/scripts/ci-failures.mjs <M>` at most
  once, before the report: `none` is `ci: pass`, a failed test `ci: fail`.
- Temporary files go in your scratchpad. Anything outside scope becomes a
  `bug:new` issue or one line under `open`.

Stop after about ten cycles, or sooner when your context grows long: push,
and list the Tests lines not yet built under `remaining`, in order. You
are resumed with them, or a fresh agent goes on from the branch when you
report `context: exhausted`. Before you stop, write `build-state.md` in
the worktree's git directory (`git rev-parse --git-dir`), at most twenty
lines covering completed row ids, their scenarios, files, helpers and
what the next journey needs. Started on a branch that has one:
read it first and explore only what it does not cover.
