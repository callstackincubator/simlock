---
name: write-user-docs
description: Write, edit, trim, or review user-facing documentation under `website/src/content/docs/`, `README.md`, or `packages/e2e/README.md` — keeping pages short, task-focused, and free of internal details. Use when creating, updating, shortening, or reviewing any guide, getting-started page, concept, troubleshooting entry, reference page, or README, or when the user says "write docs", "update the docs", "document this", "trim the docs", "clean up the docs", "explain this to users", or "update the README". Do not use for `docs/internal/`, `AGENTS.md`, ADRs, or code comments.
---

# Write user-facing documentation

Write for the person using Simlock, not the person who built it. Default to
leaving things out. Aim to keep pages short, scannable, and easy to act on.

Audience, placement, casing, values, and surface rules live in
`docs/internal/agent-rules/documentation.md` (rules 1, 2, 5, 8, and 9).
When a code change also alters the public surface, follow
`change-public-surface` (and `add-event` for events) alongside this skill.

## 1. Put each fact in one place, and keep it short

Every page answers one question and stands alone. Do not repeat the same
explanation across guides, concepts, and reference pages.

| Page kind                    | Folder                                                                                    | Soft budget   | Job                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------- |
| Getting started / task guide | `website/src/content/docs/docs/getting-started/`, `using-devices/`, `worker/`, `gateway/` | ~60–120 lines | Walk the 80% path with one recommended way. Link to reference for options. |
| Concept                      | `website/src/content/docs/docs/concepts/`                                                 | ~50–80 lines  | Explain the mental model only — no CLI walkthroughs or option tables.      |
| Troubleshooting              | `website/src/content/docs/docs/troubleshooting/`                                          | Short entries | Symptom, cause, fix for real blockers users hit.                           |
| Reference                    | `website/src/content/docs/docs/reference/`                                                | Lean lookup   | Cheat-sheet tables: 1–2 short sentences per flag, key, event, or error.    |

- **Trim before growing.** Before adding text to a long page, look for
  duplicate sentences, edge-case prose, or outdated notes to cut or merge.
- **Minor flags and config keys go in Reference only.** Do not pad a guide
  unless a user workflow actually changed or that guide already mentions
  the option.
- **Do not mirror self-describing surfaces.** Exhaustive flag syntax lives
  in `simlock <cmd> --help`, HTTP schemas in the generated OpenAPI docs,
  Node types in TypeScript, and MCP schemas in `tools/list`. Reference
  pages give the compact overview and surprises — never prose mirrors of
  those schemas.

## 2. What to leave out

Cut anything that fails this test: **will the reader be surprised, or make
a wrong decision, without it?**

- **Internal mechanics and plumbing.** Leave out how Simlock works under
  the hood: updater handoffs, warm-pool internals, reconnection backoff
  schedules, LaunchAgent/wrapper plumbing, internal files users should not
  touch (`state.db`, `history.db`, `daemon.sock`), and deprecated or no-op
  config keys. Document only files and settings a user reads or edits
  (`config.json`, `daemon.log`, `devices/`).
- **Input validation trivia.** Leave out regexes, character limits, and
  maximum key/item counts unless users routinely hit them by surprise. Let
  the CLI or API error message explain invalid input.
- **Extra interfaces inside task guides.** Pick one recommended path — CLI
  first. Do not paste HTTP JSON schemas or Node client signatures into CLI
  guides; add a one-line link to the OpenAPI docs or
  `website/src/content/docs/docs/reference/node-client.mdx` if relevant.
- **Exhaustive error codes in guides.** In guides, cover only the top 1–3
  failure cases a user is likely to hit (plain symptom and fix) and link
  to `website/src/content/docs/docs/reference/errors.mdx` or
  `website/src/content/docs/docs/troubleshooting/` for specific error
  codes.
- **Trivial or raw output.** Skip self-evident command output such as
  `Daemon stopping`. For large JSON responses, show a short, pretty-printed
  excerpt with only the fields the reader uses and `...` for the rest —
  never raw single-line JSON dumps full of internal fields.
- **Internal repository references.** Never cite ADRs, issue numbers, or
  any path under `docs/internal/` (`documentation.md` rule 2;
  `src/docs-audience.repo.test.ts`).

## 3. Structure

- **Organize by user goal, not by module or screen.** Headings name what
  the reader wants to do ("Save a prepared device", not "Baselines
  module").
- **Lead with the outcome, then the steps.** Show the reader they are on
  the right page before step 1.
- **Put prerequisites and limits up front.** Required platform, SDK, role,
  or permission goes before the steps, never at step 5.
- **Warn before destructive actions, never after.** Place warnings above
  the command they apply to.
- **Say what a feature does not do** when users predictably assume it does.
- **Use real, copy-pasteable examples.** Real-looking names (`iPhone 16`,
  `Pixel 8`, `checkout-app`), never `foo`, `test123`, or placeholders that
  break copy-paste.
- **No time-relative language.** Never write "new", "recently",
  "currently", "coming soon", or roadmap promises.

## 4. Voice

- **Everyday English:** second person, active, present tense ("Run...",
  "You get...", not "The command should be run" or "the user will then").
- **Cut filler:** no "just", "simply", "easy", "obviously", no welcome
  preambles ("In this guide you will learn..."), and no sentences that
  restate the heading.
- **No marketing adjectives:** cut "powerful", "seamless", "robust",
  "intuitive".
- **One term per concept, matching the CLI and UI exactly.** Do not invent
  synonyms for `lease`, `worker`, `gateway`, or `baseline`.

## 5. Before finishing

Do one cutting pass before committing:

1. Anything the reader does not need to finish the task → cut it.
2. Any internal detail, validation trivia, no-op setting, or copy of
   another page → cut it.
3. Any raw JSON dump or trivial command output → trim or drop it.
4. Any sentence you would not say out loud to a colleague → rewrite it.
5. Top 1–3 failure cases covered, and every step works literally as written?

When editing `website/`, run the website build check from
`docs/internal/agent-rules/toolchain.md` ("Tests agents run").
