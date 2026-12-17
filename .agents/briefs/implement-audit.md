# Mode `audit`: prove it

You start fresh on purpose: judge the diff, not how it was built.
The orchestrator supplies immutable `base`, `merge-base` and `head` from the
actual PR inputs. After fixes it also supplies `previous` (last reviewed
commit): audit `git diff <previous> <head>` and affected contracts/classes,
not the whole PR again. Missing inputs mean incomplete assessment. Run the
stale-reference sweep with that same explicit range. Recheck affected Done
when and assumptions; retain earlier evidence for unaffected claims.

**Audit `git diff <merge-base> <head>`** as someone who has not seen the spec:

- **Removed.** Save the issue body (and its parent's) to files and run
  `.agents/scripts/stale-refs.sh <range-start> <head> <issue file> [<parent file>]`: it lists
  every line in the repo that still names a path, declaration or quoted string
  the diff removed, or a word the spec's Retired words section names. Then, for every name, behaviour, limit or guarantee the diff
  removes, renames or narrows, search the repo (comments, docs, test titles,
  config, help text), directly or with bounded Haiku discovery following
  `docs/internal/EXPLORATION.md`, by
  its name and by the plain words that describe it. Fix every line that still states the
  old fact.
- **Replaced.** When one mechanism takes over another's job (a lint rule for
  a test, a type for a runtime check, a new module for an old one), list the
  cases the old one caught and prove each against the new one before
  deleting the old. A case the new one misses is a gap.
- **Accepted.** Probe alternate spellings, empty values, boundaries and
  other entry points for rules and validators. Keep exploratory probes
  temporary. For a real missed refusal, name the distinct failure and
  failing scenario or report it under `open`.
- **Promised.** For every Scope and Done when line, name the hunk or test
  that delivers it. None: do it, or leave the line unticked and say why
  under `open`. Never tick a box on intent.
- **Use cases.** Trace every Tests line to an assertion at the required
  seam in the worktree, including unchanged tests. Several lines can
  share one journey. Check its setup, action, result and relevant later
  state. Run the existing proof you rely on. For a missing outcome
  outside the spec, report `spec needs: <behaviour> at <seam>`.
  For each added case ask which realistic failure escapes the others.
  Remove duplicates only after verifying the retained test catches the
  same fault. Preserve regressions and independent risks (testing 3, 7, 9).
- **Covered, in strict test areas only** (use the full list under
  "Project checks" in `toolchain.md`). List changed functions by file.
  Remove each changed body, branch or argument in turn, run its test
  and restore the code.
  Reuse one scenario for several paths. If no assertion fails, extend
  the nearest proof or add a focused test, or report the gap under
  `open`. Report `covered <c>/<f>` for functions with all paths proven
  out of functions listed, `0/0` outside strict areas.

**Check every test you added or changed**, including setup or assertions
edited after its `test:` commit:

- Its title, assertions and fixture state make the same claim. A title with
  two claims has an assertion for each. Open
  `docs/internal/agent-rules/testing.md` and walk rule 10's list against
  it: a title clause with no assertion; "every" or "any" proved by one
  case; an order or a write read from the end state; an assertion a
  failure also satisfies; an expected value the code under test computed;
  state read from a copy taken before the act; a time boundary not
  straddled.
- It proves a claim no other test proves, through the module's surface
  (testing rules 6 and 7). One that repeats another test's claim is folded
  into that test. One that imports a module's internal file instead of its
  `index.ts` has the `why:` reason rule 6 asks for, or moves to the
  surface, even when `index.ts` exports the same name.
- Probe each distinct promise, including later effects in a shared
  scenario. Reuse strict probes for the same fault. Break the code (flip the
  condition, drop the filter, delete the call, move the constant either
  way, return early, or swap a rule for a near one: sort by another key,
  drop the tie-break, take the first instead of the lowest, drop one side
  of an `||` or `&&`) and run its file: it fails on the assertion its
  title names, not by timing out. Apply each break so that one which
  does not match fails loudly (a Python `str.replace` with an assert that
  the text was found, not `sed -i`): a break that never applied proves
  nothing. Restore the code. A test that stays green
  through the fault it claims to catch needs a better assertion.
  Report `probed <p>/<t>` on the
  `audit:` line: `t` tests added or changed, `p` probed.
- A test comparing two outputs also asserts one of them against a literal.

Run the "Project checks" in `toolchain.md` that the diff triggers. Then the
tests from mode `build` pass, and you push.
Every test command runs in the foreground, and nothing is left running:
no `run_in_background`, no
trailing `&`, no loop that sleeps, no bare `cat > file`. The tool guard
refuses each; a background job would hold your report until it ends or
hits its 30-minute cap, which stalls the whole delivery.

**A failing test you did not touch**, locally or in a failed CI run
(`gh run view <id> --log-failed`):

1. An open `flaky-test` issue names it
   (`gh issue list --label flaky-test --search "<title>"`): list it under
   `flaky` and move on.
2. Otherwise run that one file up to three times in a worktree of the base
   commit (`.agents/scripts/worktree.sh --detach <merge-base> --prepare`
   prints its path), with the
   one-file command from `toolchain.md` (testing rule 5). It fails there:
   open a `bug:new` issue labelled `flaky-test` naming the file, the title
   and the error line, list it, and move on. It never fails there: it is
   yours.

Never rerun the whole suite to decide. Never skip, disable or loosen a test.

**Slow lane.** List every Done when line that needs the slow lane
(`toolchain.md`) under `hardware`. Do not run it: the orchestrator does.
