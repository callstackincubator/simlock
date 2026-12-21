# Revising table designs

Use the existing rows and the [original feature template](../../../docs/internal/templates/legacy-feature.md).
Change only affected rows and their dependants. Check and approve the
[design](design.md#post) before writing [tasks](tasks.md#post).

## Feature

1. The business sections, from the interview. Push back on anything that
   names a mechanism where an outcome is meant.
2. Behaviours: one row per thing an invoker does and sees, with its seam
   and cases. Prefer fast integration through the user's entry point.
   Select inputs by distinct outcome or credible failure, including what
   happens on retry. Split the feature into tasks here: vertical slices, each a
   PR one agent can land, about ten Behaviours rows and twenty modules at
   most. A small feature is one task. Task cells hold `T1`, `T2`. A row
   that claims "every", "any", an order or one write names the cases that
   prove it; a claim an existing test already proves names that test. The
   seam names the helper or test (`path:line`) that brings the system to
   each case's starting state. Run existing scenarios to verify reachability
   and today's answers. Use a temporary test only for missing observations,
   through the same seam. Use the matching lane from "Tests agents run"
   in `write-tests`. Never commit the temporary test. The Seam cell then ends `reached: <n>/<n>`, and each
   case says `(today: <result>)`. A case the run cannot reach gets another
   seam, or the helper becomes a row; a case whose answer today is already
   the proposed one proves nothing, so drop it or find the input that
   differs.
3. Stored state, Interfaces and Existing code, as each template comment
   says. Every Stored state row fills "Written by the old version, or
   under the old default" and "Absent or pruned" (`—` when neither can
   happen). Each new wait under Interfaces states `Limit:` and
   `Late answer:`. Fill each Interfaces row's Shown on cell with every
   place that shows what the row adds, each followed by the Behaviours
   row that proves it there or `not shown: <why>` (`—` for a row nothing
   outside the code reads), searching each printer, serializer and relay
   before you write it; where a value reaches two places from two sources
   (the request, what the driver resolved), the row says which. Fill Existing code by searching for the state and the
   code paths the feature changes, not for names, and always run these
   four: the tests that pin the old value or default; every implementation
   and fake of an interface the feature changes (`ast-grep`); the website
   docs and module manuals that name a changed key or string; and
   `.dependency-cruiser.mjs` for each new import across modules. Read
   every hit, and write each search on the `Searches:` line as
   `<pattern> → <n> hits: <k> rows, <m> unaffected`: a hit is a row or is
   named unaffected, none is left over. Open every line you cite. For each
   value a row sends to another module, process or tool, open the line
   that accepts it and check the value passes. What a row rests on about
   another tool, the OS or a runtime (a reply's shape, whose id it keeps,
   what outlives a restart) is run, not read: the row cites it as
   `ran: <command> → <the line it printed>`. A call the product will make runs with the
   values it will send, refused and repeated calls included, and the
   captured replies are what the tests' fake answers. What cannot run here
   or in CI goes under Open questions.
4. Walk each Behaviours row through the code: its entry point, each
   function that must change, each thing it needs from another task. What
   it needs is a row; add the ones the walk finds. A point you cannot
   settle goes under Open questions, never into a row as a guess.

Then, on the draft file:

- every refusal, printed line and failure a caller can see in Stored
  state and Interfaces is a case of a Behaviours row;
- every Completion condition ends with the ids of the rows that deliver
  it, a Behaviours row among them: `(B3, S1)`;
- every task that uses a row lists itself under that row's Used by;
- `node .agents/scripts/spec-lint.mjs --feature --body-file <file>` prints
  no `B` line.

## Task

One body per task, in dependency order, started from the task skeleton
(`toolchain.md`), which fills Part of, Rows, Tests ids and Depends on.

- Rows: add an Existing code row the task must handle that its Handled by
  cell does not name.
- Facts: only what no row of the parent holds. A command, flag, output
  shape or fixture a Tests line uses is run on `main`, or checked to
  exist, and cited.
- Tests: keep every row id. Group related rows around a user action and
  its consequences. Cite existing proof or name the missing assertion.
  A helper or branch by itself earns no case (testing rules 3 and 7).
- Modules touched: every file the PR will change, as a backticked path;
  the [overlap check](tasks.md#check) reads them.
- Depends on: add a task, of this feature or another, that changes the
  same function or lines, or trips the same project check in
  `toolchain.md`, with `because: <symbol or file>`. Tasks that only add
  to one file in different places run at once.
- Done when: lines a reviewer can check from the diff, the suite or a
  command from `write-tests` or `toolchain.md`; one that needs the slow lane says so and
  names its test.
- Retired words: every word whose meaning the task ends.
- The scenario: the task that completes the feature's outcome adds or
  extends a brief under `e2e/release/`, in the form of the briefs there
  (Needs, Docs, Fast tests, Steps, Must see, Failure), that walks every
  Completion condition with the feature's docs pages as the expected
  behaviour. It is under Modules touched, and its Done when line reads
  only "the brief `e2e/release/<file>` walks each Completion condition".
  The weekly `release-e2e` routine runs it on `main`; a feature with no
  brief first meets a real device on release day.
- Nothing `always-in-scope.md` covers.
