# Mode `audit`: prove it

You start fresh on purpose: judge the diff, not how it was built.
The orchestrator supplies immutable `base`, `merge-base` and `head` from the
actual PR inputs. After fixes it also supplies `previous` (last reviewed
commit): audit `git diff <previous> <head>` and affected contracts/classes,
not the whole PR again. Missing inputs mean incomplete assessment. Run the
stale-reference sweep with that same explicit range. Recheck affected Done
when and assumptions; retain earlier evidence for unaffected claims. With
`remaining`, prove only what it names.

**Audit `git diff <merge-base> <head>`** as someone who has not seen the spec:

- **Removed.** Save the issue body (and its parent's) to files and run
  `.agents/scripts/stale-refs.sh <range-start> <head> <issue file> [<parent file>]`: it lists
  every line in the repo that still names a path, declaration or quoted string
  the diff removed, or a word the spec's Retired words section names. Then, for every name, behaviour, limit or guarantee the diff
  removes, renames or narrows, search the repo (comments, docs, test titles,
  config, help text), directly or with bounded economy-tier discovery following
  `.agents/skills/explore-before-change/SKILL.md`, by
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
  "Project checks" in `toolchain.md`). List the changed functions with a
  path whose loss does one of the harms testing rule 3 lists, and the
  harm. Leave out the rest. Remove each such path in turn, run its test
  and restore the code.
  Reuse one scenario for several paths. If no assertion fails, extend
  the nearest proof or add a focused test, or report the gap under
  `open`. Report `covered <c>/<f>` for functions with all those paths proven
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
- Read every one. Probe only where reading leaves a doubt or a miss is
  costly: a strict area, the regression test of a bug, a safety, ownership
  or data-loss promise, or an assertion you suspect a wrong implementation
  also passes. A test the build saw fail on its named assertion is proven:
  don't probe it again. For a probe, break the code (flip the
  condition, drop the filter, delete the call, move the constant either
  way, return early, or swap a rule for a near one: sort by another key,
  drop the tie-break, take the first instead of the lowest, drop one side
  of an `||` or `&&`) and run its file: it fails on the assertion its
  title names, not by timing out. Apply each break so that one which
  does not match fails loudly (a Python `str.replace` with an assert that
  the text was found, not `sed -i`): a break that never applied proves
  nothing. Restore the code. A test that stays green
  through the fault it claims to catch needs a better assertion.
  Report `probed <p>`, the count you ran; no number is owed. An
  assertion you doubted and could not settle goes under `open`, by name.
  Never delete or weaken a test to change a count.
- A test comparing two outputs also asserts one of them against a literal.

Run the "Project checks" in `toolchain.md` that the diff triggers. Then the
tests from mode `build` pass, and you push.
For an unrelated failure use `write-tests`, “A flaky or failing test you
did not touch”. Use `.agents/scripts/worktree.sh --detach <merge-base>
--prepare` for up to three base attempts (testing rule 5). Record confirmed
inherited failures with their issue numbers under `flaky`.

**Slow lane.** List every Done when line that needs the slow lane
(`toolchain.md`) under `hardware`. Do not run it: the orchestrator does.
