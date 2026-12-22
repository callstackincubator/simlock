---
name: change-agent-kit
description: Change the agent kit itself — a skill, a worker assignment, a stage or review brief, a hook or delivery script, a rule file or a label — together with every other file that reads it, and run the test that holds the pair. Use when a change touches `.agents/skills/`, `.agents/model-routing.json`, `.claude/settings.json`, `.agents/scripts/`, `docs/internal/agent-rules/`, `.github/labels.json` or a root or module `AGENTS.md`, or when the user says "add a rule", "change the reviewer", "update the brief", "add a hook", "add a routine", "agents keep doing this" or "why did the agent not read that".
---

# Change the agent kit

Skills own procedures. Put a worker's instructions and report contract in
the owning skill's `references/`. Generate its assignment with
`.agents/scripts/assignment.mjs`; the launcher skill is for the parent
only. Keep model and effort in `.agents/model-routing.json`. Share policy by rule number and
module knowledge through manuals. Scripts validate assignments and
evidence; don't parse policy prose into prompts. Rule numbers below refer
to `docs/internal/agent-rules/documentation.md` unless otherwise named.

Agent kit work is direct (`docs/internal/agent-rules/delivery.md` rule
19): no issue and no spec session. Say the plan in the session first,
one line per PR in the order they merge, each PR changing one thing in
the pipeline so step 5 can measure it. The `make-change` skill holds the
branch, the PR body and the ending of each.

## 1. Put it in the strongest place

Before writing prose, ask whether a check could hold it (rule 10). In
order: a test or a lint rule; a hook's refusal message; a `why:` comment
at the one spot it binds; the module's manual (rule 7); a rule file; and
the steps of a task in a skill (rule 11). Once a check holds a rule, its
prose is one line that names the check.

A line that restates code, a list beside it or a value code defines is
deleted, not fixed (rules 7 and 8).

## 2. Change its readers with it

| You edit                                                | Also read by                                                                                                                                                                                                                                                             | Held by                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| "Tests agents run" in `write-tests`                     | Included in builder and triage assignments. `review-inputs.sh` extracts the pinned table for code reviewers. `spec-lint.mjs` checks Done when commands against it.                                                                                                       | `src/tests-agents-run.repo.test.ts`, `src/review-inputs.test.ts`, `src/spec-lint-commands.repo.test.ts` |
| "Checks agents never run" in `toolchain.md`             | `.agents/scripts/spec-lint.mjs` takes the commands a Done when line may not name from it; `SCRIPTS`, `TOOLS` and `NODE_SCRIPTS` in the tool guard are the checks it refuses a sub-agent.                                                                                 | `src/spec-lint-commands.repo.test.ts`, `src/tool-guard.test.ts`                                         |
| "Routines" in `toolchain.md`, or a routine's skill      | The table lists each routine's skill, and `.agents/skills/make-change/references/finish.md` holds their shared PR ending. `.agents/scripts/pr-body-check.mjs` holds what a routine's branch may change.                                                                  | `src/pr-body-check.test.ts`                                                                             |
| A worker reference                                      | The role opens it. `review-inputs.sh` pins lens briefs and protocol; `model-router.mjs` sends only the assigned specialist brief.                                                                                                                                        | `src/skills.repo.test.ts`, `src/review-inputs.test.ts`, `src/model-router.test.ts`                      |
| Worker role or scope                                    | `assignment.mjs` assembles the launch. `worker-role.mjs` reads assignment identity for guards. Keep permitted work, policy and the report in sync.                                                                                                                       | `src/deliver-step.test.ts`, `src/model-router.test.ts`, `src/tool-guard.test.ts`                        |
| A stage agent's report block                            | `REPORT` and the checks beside it in `.agents/scripts/report-guard.mjs`: the agent may not stop before its last message is that block.                                                                                                                                   | `src/report-guard.test.ts`                                                                              |
| The ledger tag ("Review measurement" in `toolchain.md`) | `worker-role.mjs`, `.agents/scripts/deliver-step.mjs`, which writes the tag on every stage prompt, and `.agents/scripts/review-metrics.mjs`, which reads the runs so tagged.                                                                                             | `src/tool-guard.test.ts`, `src/deliver-step.test.ts`                                                    |
| What counts as a local path, in `local-paths.mjs`       | `deliver-step.mjs` and `review-ledger.mjs` rewrite such paths before they write to a PR; `pr-body-check.mjs` fails a body that holds one.                                                                                                                                | `src/local-paths.test.ts`, and each script's own test                                                   |
| The `deliver` skill                                     | `deliver-step.mjs` decides the next stage and prints its prompt; `NO_MANUAL_SKILL` in the manual hook finds the skill by name in the transcript.                                                                                                                         | `src/deliver-step.test.ts`, `src/manual-hook.test.ts`                                                   |
| Any skill                                               | Its name, description and size, and every path it names in backticks. The paths it holds the steps for are in `.agents/scripts/skill-paths.mjs`: the edit hook names the skill to an agent that edits one, and `instruction-reads.mjs` counts the edits made without it. | `src/skills.repo.test.ts`, `src/edit-hook.test.ts`                                                      |
| A note under `.agents/memory/`                          | `.agents/scripts/notes.mjs` lists it when a session starts, or the edit hook sends it for its `paths`. The `remember` skill holds the steps for writing one.                                                                                                             | `src/memory.repo.test.ts`, `src/notes.test.ts`                                                          |
| A module manual, a flow doc, the Modules table          | The manual's shape and budget, and the architecture map's links (`docs/internal/templates/manual.md`).                                                                                                                                                                   | `src/docs-manuals.repo.test.ts`                                                                         |
| The Ask's form, or what an answer may start (`ask.mjs`) | `docs/internal/templates/ask.md`, the option table of the `ask-owner` skill, and the `dispatch` skill, which acts on each `then:` word the script prints.                                                                                                                | `src/ask.test.ts`                                                                                       |
| `.github/labels.json`                                   | The Labels workflow syncs it to GitHub; `.agents/scripts/gh-labels.mjs` checks the labels a sub-agent sets; `STATE_LABEL` in `.github/workflows/issue-state.yml`.                                                                                                        | `src/labels.repo.test.ts`, `src/issue-state.repo.test.ts`                                               |
| A hook's wiring                                         | `.claude/settings.json` names the event, the matcher and the script. `.agents/scripts/session-env.sh` puts `.agents/shims/` first on PATH, which is how `gh` calls are checked.                                                                                          | The script's own test                                                                                   |
| A hook Codex should run too                             | `.codex/hooks.json` wires events to `.agents/scripts/codex-hook.mjs`, whose `SCRIPTS` table names the script per event and tool. Codex reads the main checkout's copy: the change binds once `main` has it and the machine trusted it again (`toolchain.md`, "Codex").   | `src/codex-hook.test.ts`                                                                                |
| A hook Antigravity should run too                       | `.agents/hooks.json` wires events to `.agents/scripts/agy-hook.mjs`, whose `SCRIPTS` table names the script per event and tool. Antigravity runs a worktree's own copy with no trust step: the change binds there at once (`toolchain.md`, "Antigravity").               | `src/agy-hook.test.ts`                                                                                  |

A rule is cited by file and number from skills, briefs, hook messages, the
`fail_text` lines of `lefthook.yml` and the class of a review finding.
Before moving or renumbering one, find its citations:
`rg -n '<topic> rule <n>\b|<file>\.md.{0,20}rule <n>\b' .claude .agents docs lefthook.yml`.

## 3. A hook or a script

- Its header comment is its documentation: what it refuses, repairs or
  prints, and its options. The rule files point at the header instead of
  repeating it. Change the header with the behaviour.
- A refusal exits 2 with the reason on stderr, which the agent reads (the
  header of `tool-guard.mjs`). Write the reason as what to do instead.
- The harness moves a long hook text to a file and shows the agent only a
  preview. The header of the manual hook says how it keeps one call's text
  under `LIMIT` and sends the rest with the next call.
- Exercise the script as a process in the closest workflow test. A new
  test file uses `src/<script name>.test.ts`. Write the failing case first: the
  `write-tests` skill.
- `.agents/scripts/*.mjs` is already an entry pattern in `.fallowrc.json`;
  a script elsewhere needs its own entry.

## 4. A brief, a reviewer or a review rule

The reviews of a PR run on the rules, the briefs and the protocol of the
PR's base, which `.agents/scripts/review-inputs.sh` copies into the inputs
directory (its opening section). So the PR that
changes a brief is reviewed by the old one. To see what the new text
finds, replay a frozen review with it:
`.agents/scripts/review-replay.sh <pr> <round> [<rules commit>]`; its
header gives the options, and `docs/internal/REVIEW-EVALUATION.md` how a
reviewer change is judged.

## 5. Measure the change

Change one thing in the pipeline at a time and compare the rows before and
after (`docs/internal/DELIVERY.md`, "Watching the pipeline"):

- `node .agents/scripts/instruction-reads.mjs [--since <date>] [--role <stage/role>]`:
  how often each role's runs open each rule, brief and manual, load each
  skill, and edit a skill's paths without it. This is the number for a
  rewrite of the rules, the briefs, a skill's description or the root
  `AGENTS.md`. `--sessions` adds the sessions no ledger line tags.
- `node .agents/scripts/delivery-counters.mjs --since <date>`: the per-PR
  counters a delivery change is judged by.

Both prefer the issuing clone's journal. `--routed` excludes legacy transcripts.
Inspect coverage with `node .agents/scripts/model-router.mjs metrics <issue>`.

## 6. Run

Keep agent workflow tests small. Exercise the normal path through the
script and a couple of likely failures, such as a changed PR head or a
lost claim. Prefer one representative input per outcome. Extend a scenario
before adding parameter combinations or a new file.

Run the test files the table names for what you touched, each by its path:
`pnpm exec vitest run --project unit <file>`, and `pnpm typecheck` when a
test changed. The push hook runs every `*.repo.test.ts`, and the commit
hook lints a changed script's comments and a changed test's lines
(`toolchain.md`, "Checks agents never run").
