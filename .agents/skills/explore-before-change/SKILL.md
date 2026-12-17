---
name: explore-before-change
description: Find out what the code does today before changing, specifying or reporting on it — choose between a direct search and a delegated one, search by name or by code shape, read each hit in its context, and report facts with their evidence and what the search did not cover. Use when a task starts in code you have not read, when you must answer "where is this handled", "who calls this", "does anything already do this" or "is it safe to change", before writing a helper that may already exist, before handing a search to a sub-agent, or when the user says "explore", "map this area", "find every place that" or "check how this works today".
---

# Explore before a change

A review does not require an exploration stage.

## 1. Search yourself, or delegate?

| The question                                                                    | Do                            |
| ------------------------------------------------------------------------------- | ----------------------------- |
| A known symbol, a path, a straightforward lookup                                | `rg` and read the source      |
| A code shape: a call form, a construct, a helper's body written again           | `pnpm exec ast-grep` (step 3) |
| A bounded question or a module search that saves context, or can run on its own | a helper (step 4)             |

A file you do not know and a long output are not reasons to start a
helper. Batch related questions into one assignment; never one helper per
fact. The user's limits on delegation come first.

## 2. Read the manuals first

Load the module manual of every directory on the path before reading its
source: `src/<module>/AGENTS.md`, or `ui/AGENTS.md`. For a path that runs
through several modules, the flow doc under `docs/internal/flows/`.

## 3. Search

| What                                       | Command                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Find a code shape                          | `pnpm exec ast-grep run --lang ts -p '<pattern>' src`, again with `--lang tsx` for `ui/src` |
| Find a shape a pattern cannot say          | `pnpm exec ast-grep scan --inline-rules '<YAML rule>' <paths>`                              |
| What a module exports, before a new helper | `pnpm exec ast-grep outline <dir> --items exports`                                          |
| A file's structure, before reading it      | `pnpm exec ast-grep outline <file>`                                                         |
| How ast-grep read a pattern                | add `--debug-query=pattern`, or `=ast` for the code's tree                                  |

Check a zero result against a known match and a count against a broader
search. For generics, async, empty catches and JSX, see `references/patterns.md`.

## 4. Hand a search to a helper

Every assignment names its question, its scope and its commit. Pick the
model by what the answer decides:

| The helper must                                             | Model    |
| ----------------------------------------------------------- | -------- |
| Locate candidate evidence                                   | economy  |
| Settle relationships that stay ambiguous                    | standard |
| Judge architecture, ownership or concurrency of consequence | advanced |

An economy worker locates; it does not certify correctness or absence. The same
evidence contract applies to its report and to your own search.

## 5. Read each hit in its context

Read every result in enough surrounding source to check its guards, its
callers and its state transitions before relying on it. Broaden a search
or escalate an ambiguous answer; never turn uncertainty into a
conclusion.

## 6. Report

A report, yours or a helper's, returns:

1. the commit and the question, with the searched paths and the search
   terms;
2. facts: opened `path:line` locations with short supporting excerpts;
3. uncertainties, excluded paths and unanswered questions;
4. coverage: complete for the stated search, or incomplete, naming output
   truncation, budget limits and omitted scope.

No matches proves only that this search found nothing, never that no
implementation or caller exists. Limit a discovery report to about 30 facts and say what was left out.

## 7. Tell a delta from a contradiction

- A requested change that differs from today's code is an intended delta,
  not by itself a contradiction.
- An ADR accepted for a future state remains a target.
- Report a conflict between two binding requirements separately from an
  implementation gap.

## 8. Reuse evidence with its commit

Verified evidence may be reused in an issue's Facts, a handoff or an
implementation stage map, with its commit and scope attached. At a later
commit, compare the changed paths and dependencies and revalidate the
entries they touch. When that cannot be determined, mark the map stale
and repeat the search. Reuse is navigation, never a substitute for a
reviewer's own reading of the source.
