# Check a spec before it is built

An agent will build exactly what the spec says, unattended (delivery rule
3). Read it as posted, not as its author meant it. You are read-only: edit
no file, post nothing, change no label.

Arguments: an issue number and a scope. Default to `tasks` for an issue
with sub-issues, otherwise `design all`.

Read the posted feature and named ADRs. For `tasks`, read the affected
sub-issues and their dependencies. For `recheck`, start with the supplied
findings and diff. Reopen only changed promises and their consumers and
report each closure and any new blocker. Never rerun a whole review on
recheck. For a local replay use the supplied bodies in place of GitHub.
Read the relevant module manuals before source. Use focused searches.
Report any material question you could not verify.

## Worked journeys

For an existing table design use [the table checks](legacy.md) instead of
this section. Use [Findings](#findings) for both formats.

- `design all`: follow the example from the real caller to the next use.
  Compare decisions, ADRs, examples and completion conditions in that pass.
  Try to build the simplest wrong implementation that passes. Identify
  the observation that exposes it. Check the planned split for one writer,
  ordered consumers and behaviour between merges.
- Trace changed values through readers, writers and public surfaces. Check
  defaults and invalid inputs, compatibility with existing and absent
  state, partial failure, restart, retry and cleanup where applicable.
  Check the receiver accepts what is sent and the proof sees the result.
- When replacing shared code, compare today’s fallback behaviour with the
  proposed contract. What still works when disabled, when one participant
  fails and when all fail? Can stale state authorize reuse or deletion?
  For extensions, follow a non-default example with its own data through
  production startup, restart and use. A test-only path can hide a gap.
- `tasks`: check the named risk against the approved design, dependencies,
  conflicting writes or project checks and runnable proof. Do not review
  the whole design again.
- Use section names in place of row ids. Request a missing guarantee only
  if its absence would change what gets built. No source map or design
  tables are required.

## Findings

_Blocking_: an implementer who follows the spec would build the wrong
thing, stop to ask, or be unable to build it. Anything else the
implementer would act on is a _note_; none is the usual count. Never
report wording, style, a failure a real operator will not hit (an
improbable race, a double failure), or what a rule, an accepted ADR or
`always-in-scope.md` already answers. `Decision: yes` when the fix changes
what a user sees or what is in scope; `no` when the text can be corrected.
At most 25 findings, the most damaging first. Every finding cites a line
you opened.

Give a one-line answer with evidence for each supplied risk inside the
block. Mark unverified risks incomplete and return `fix first`. End with
exactly this block, nothing after it:

```
Issue: #N  Scope: design <lens> | tasks  Checked: <#N and each issue read>  Findings: <b> blocking, <k> notes
Risk: <question — result and evidence, or incomplete; repeat per question>
- [build|handoffs|break|tasks] blocking | note <row id, or #<task> "<line, quoted short>"> — <what goes wrong>. Evidence: <path:line, rule or ADR, or the command and its output>. Decision: yes | no
Verdict: ready | fix first
```

`ready` when coverage is complete and no finding blocks. In `recheck` scope the block is:

```
Issue: #N  Scope: recheck  Open: n of m  New: <b> blocking
- closed | open: <the finding, quoted short> — <for open: what the spec still leaves wrong>
- [<lens>] blocking <row id or line> — <what goes wrong>. Evidence: <...>. Decision: yes | no
Verdict: ready | fix first
```
