# Stage 4: design

Write the feature from `docs/internal/templates/feature.md`, have it
checked against the code, and settle the approval. No task body exists
until this stage is done.

## Write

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
   in `toolchain.md`. Never commit the temporary test. The Seam cell then ends `reached: <n>/<n>`, and each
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
5. A row or Completion condition that sets a bound from a measurement (a
   time, a CPU or memory figure, a ratio between two of them) names the
   comment or ADR section that holds the runs. They ran the path the row
   describes, through the product's own command, at least three times a side
   with the sides taken in turn, and the bound lies outside both sides'
   ranges. Numbers from a spike, a prototype or steps run by hand set no
   bound: the row then states the direction only ("less CPU than a quick
   copy"), and the test that proves it records the figures.

Then, on the draft file:

- every refusal, printed line and failure a caller can see in Stored
  state and Interfaces is a case of a Behaviours row;
- every Completion condition ends with the ids of the rows that deliver
  it, a Behaviours row among them: `(B3, S1)`;
- every task that uses a row lists itself under that row's Used by;
- `node .agents/scripts/spec-lint.mjs --feature --body-file <file>` prints
  no `B` line.

## Post

Open questions must be empty first: ask them in one round. Then:

```bash
gh issue edit <N> --body-file <file>
gh issue comment <N> --body-file <file holding: Design posted: <sections added or changed, one line>.>
```

Push every ADR draft to its PR branch.

## Check

First one `spec-checker` with `#<N> design consistency` and `model:
"sonnet"`: it reads only the body and its ADRs. Fix what it reports, so
the readers of code below get a body that agrees with itself. Then start
`spec-checker` agents with the Agent tool, no model, all in one message:

- distinct consequential questions for each lens: three checkers, `#<N> design build`,
  `#<N> design handoffs`, `#<N> design break`;
- otherwise: one, `#<N> design all`. Each checker reads the same code again,
  so three cost three times one.

Write nothing while they run but the answers to questions they do not
touch. When all have reported:

1. Fix each blocking finding marked `Decision: no` in the row it names,
   and in every row that cites that row. Only you edit the body.
2. Put every finding marked `Decision: yes` to the maintainer in one
   interview round, then fold the answers into the rows.
3. Post the body. `SendMessage` each checker that reported a blocking
   finding `recheck` and the diff of the body, nothing else. Fix what it
   reports and send that diff once more.
4. When the rechecks end, and only when the first check reported three
   blocking findings or more, or a fix changed a Seam cell or a Stored
   state row: start one new `spec-checker`, `#<N> design build`, on the
   body as posted (a recheck reads only what a fix changed). Steps 1 to 3
   for what it reports, with no second fresh check. A finding still open
   after that goes into the approval, not into another fix.

Notes never start a round: fix one when the fix is one row and decides
nothing.

## Approve once

Post this summary as a comment on the feature:

```
#<feature> <title>: <link>
ADR <nnnn> (PR #<n>): <what it decides, one or two lines>
Decided in the session: <each one, a line>

| Task | What it delivers | Rows | Depends on |
| ---- | ---------------- | ---- | ---------- |
| T1   | <one line>       | B1, B2, S1 | —    |

Check: ready | <n> open findings, one line each
```

- No new ADR, no `Decision: yes` finding and none open: head it
  `Design settled: nothing left to decide.` and go on to stage 5.
- Otherwise offer: approve; approve and accept the open findings listed;
  or change something, which reopens the interview for that point and the
  check for the rows it changes. Attended, ask with `AskUserQuestion`;
  unattended, head the comment `Approve?`, end with the choices and end
  the run.

On approval, set every ADR the feature links to _Accepted — not yet
implemented_ on its PR branch. An accepted ADR's PR stays open: it is the
bottom of the feature's stack (delivery rule 15).
