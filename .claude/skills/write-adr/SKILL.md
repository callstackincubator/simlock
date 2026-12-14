---
name: write-adr
description: Write an architecture decision record, or change one's status — decide whether a decision needs a record, take the next number, write the file and its index row, mark the records it narrows or supersedes, and move its status with the feature. Use when adding or editing a file under `docs/internal/adr/`, when a decision binds more than one task or would be expensive to reverse, when an accepted decision has to change, or when the user says "write an ADR", "record this decision", "supersede ADR 0038", "this needs an ADR" or "flip the ADR to Accepted". Inside a spec session, the `spec-session` skill decides when; this skill is the how.
---

# Write an ADR

An ADR explains why a choice was made, so a later reader can tell a
deliberate constraint from an accident. The conventions are in
`docs/internal/adr/README.md`; the status rule is delivery rule 10 in
`docs/internal/agent-rules/delivery.md`.

## 1. Does the decision need a record?

A decision that constrains more than one task, or would be expensive to
reverse, becomes an ADR (delivery rule 10). A feature answers what and
why, a task answers how for one PR, and an ADR answers how only for such
a choice (`docs/internal/DELIVERY.md`, "Where ADRs fit").

An ADR holds the decision, its reasons and what was rejected. Shapes,
messages, limits and state live in the feature's design tables, and the
ADR points at the feature for them ("ADRs" in
`.claude/skills/spec-session/interview.md`).

| The decision                                 | Do                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------- |
| New, and no ADR covers the area              | A new ADR: steps 2 to 6.                                            |
| Changes or narrows what an accepted ADR says | A new ADR that supersedes or narrows it: steps 2 to 6, then step 5. |
| An ADR's feature left spec, or closed        | A status change only: step 7.                                       |

An ADR is never edited to say something different. Only its Status and
its index row change after it is accepted.

## 2. Take the next number

Numbers follow the order of acceptance and are never reused. Take the
next one free on `main` (the files in `docs/internal/adr/`) and in open
PRs:

```
gh pr list --limit 100 --json files -q '.[].files[].path' | grep docs/internal/adr/
```

Open the ADR's PR at once, so another session cannot take the number.

## 3. Write the file

The file is `NNNN-kebab-case-title.md` in `docs/internal/adr/`. Read the
newest ADR in the directory first and keep its shape:

- **The title is the decision as a sentence**, after the number.
- **A header list**: `- **Status:**`, `- **Date:**`, `- **Issue:**` with
  the issue it belongs to, then one item per relation to another ADR
  (narrows, supersedes, depends on), naming that ADR's file and the
  sections it touches. The Status item keeps exactly that form:
  `.agents/scripts/adr-flip.mjs` and `src/adr-index.repo.test.ts` read it.
- **Context**: what is true today and what forces a choice.
- **Decision**: numbered parts. Other documents cite a part by its
  number (`ADR 0061 §1`).
- **Consequences**.
- **Alternatives**: each one considered, and why it was rejected.

Show the decision, not only describe it. Where it helps, add the Mermaid
diagrams the README asks for (the modules before and after, a sequence
with its failure paths, a state diagram), each within the box count it
gives. The text still states the decision on its own.

## 4. Set the status

| Status                         | When                                                        |
| ------------------------------ | ----------------------------------------------------------- |
| Proposed                       | while its feature is still `feature:spec`; not binding      |
| Accepted — not yet implemented | from the moment the feature leaves `feature:spec`; a target |
| Accepted                       | when the feature closes; code that contradicts it is a bug  |
| Superseded by NNNN             | when a later ADR replaces it; no longer binding             |

A feature does not leave `feature:spec` while any ADR it links is still
Proposed (delivery rule 10). The maintainer approves a new ADR with its
feature; on that approval the spec session sets it to Accepted — not yet
implemented on its PR branch (`.claude/skills/spec-session/design.md`).

## 5. Add the index row, and mark what it changes

- Add the ADR's row to the table in `docs/internal/adr/README.md`: its
  number linking the file, its title, its status. Rows stay in ascending
  order.
- A superseded ADR's Status is updated to point at the new one, in its
  file and in its row.
- A narrowed ADR's row records which of its sections the new ADR narrows,
  as the existing rows do.

`src/adr-index.repo.test.ts` fails a file with no row, a row whose status
differs from the file's Status item, and rows out of order.

## 6. Open the PR

- In a spec session the branch is `feature/<N>-adr`, and the ADR's PR is
  the bottom of the feature's stack. It stays open once accepted and is
  reviewed before the first task builds (delivery rule 15).
- Recent subjects read `docs(adr): NNNN`, then the decision.
- The PR that implements a change updates the docs it makes true. Nobody
  fixes a doc that describes an accepted target back to today's code.
- An end-user doc never cites an ADR (documentation rule 2). A manual or
  a flow doc holds no rationale: it cites the ADR (documentation rule 7).

## 7. Move the status with the feature

When the feature closes, each ADR it produced goes from Accepted — not
yet implemented to Accepted:

```
node .agents/scripts/adr-flip.mjs <nnnn> [<nnnn> ...] --branch <branch>
```

It edits the Status item and the index row, commits, checks the commit
with `.agents/scripts/adr-flip-check.mjs` and pushes it. The delivery of a
feature runs it while merging the stack; for a feature closed without it,
the flip is the maintainer's (`docs/internal/DELIVERY.md`). A flip commit
changes only Status items and index rows, or the check fails it.

An ADR that stays Accepted — not yet implemented with no open feature
behind it is a gap: either the feature is missing or the status is stale.
Report it.

## 8. Run

```
pnpm exec vitest run --project unit src/adr-index.repo.test.ts
```
