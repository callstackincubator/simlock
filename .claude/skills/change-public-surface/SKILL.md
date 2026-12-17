---
name: change-public-surface
description: Change anything a user or an integrator of the built tool meets, and keep the website docs, the printed strings and the wire protocol true in the same change. Use when adding, removing or altering a CLI command, flag, output or exit code; a configuration key or default; an HTTP route, body or error code; an MCP tool; a `simlock/client` or `simlock/admin` export; a console screen; an install step or prerequisite; or any help text, usage banner or error message. Also use when the push hook fails on `docs-surface-check` or `protocol-bump-check`.
---

# Change the public surface

The public surface is everything a user or an integrator meets. Nothing
generates the website pages that describe it, so the change that alters
the surface updates them: a page that is false is trusted anyway. Two
checks on push hold the mechanical half; the review holds the rest
(documentation rule 9). Rules cited below are in
`docs/internal/agent-rules/documentation.md` unless another file is named.

An event is a surface with its own steps: the `add-event` skill.

## 1. Name what changes

| Surface                                       | Changes in                                                                 | Module steps                                             |
| --------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------- |
| A daemon operation, its schema, an error code | `src/contract/`                                                            | "Adding an operation" in `src/contract/AGENTS.md`        |
| A CLI command, flag, output or exit code      | `src/cli/`                                                                 | `src/cli/AGENTS.md`                                      |
| A configuration key or default                | `src/core/config/` and its parts; a driver's or a module's definition file | `src/driver-registry/AGENTS.md`, `src/modules/AGENTS.md` |
| An HTTP route, body or error code             | a `declareRoute` call in `src/http/`                                       | `src/http/AGENTS.md`                                     |
| An MCP tool                                   | `src/mcp/`                                                                 | `src/mcp/AGENTS.md`                                      |
| A client export                               | `src/client/index.ts`, `src/admin/index.ts`                                | `src/simlock-client/AGENTS.md`                           |
| A console screen                              | `ui/`                                                                      | "Adding a page" in `ui/AGENTS.md`                        |
| The `@simlock/e2e` provider's options         | `packages/e2e/src/index.ts`                                                | `packages/e2e/README.md`                                 |

The header of `.agents/scripts/docs-surface-check.mjs` lists the exact
files the push hook counts as surface. A change that passes through
several rows (an operation with a command and a route) does every row's
steps.

## 2. Update the website in the same change

Follow the `write-user-docs` skill for voice, scope, and length when
editing any page under `website/src/content/docs/` or `README.md`.

1. Find every page that describes it. The module manual's `Surface:` line
   names its reference page; then search the pages for the command, key,
   route or code by name: `rg -n '<name>' website/src/content/docs/`.
2. Update the reference table that lists it (1–2 short sentences per flag
   or key). Update a guide only when an existing guide mentions it or a
   user workflow changed — do not copy option specs into guides.
3. A new task a user can do gets its own page, lower-case `.mdx`, matching
   its neighbours (rule 5). The sidebar lists every page of a folder by
   its frontmatter `sidebar.order`; there is no list to edit.
4. Write for someone who installed the tool and never saw this
   repository: no ADR, no issue number, no path under `docs/internal/`,
   no internal file name (rule 2; `src/docs-audience.repo.test.ts`). State
   the fact itself.
5. Say what a user needs to use it, and stop (rule 13): no inner
   workings, no reasons it was built so, no row for every answer or exit
   code a case can produce. Edit the sentence that changed; an entry you
   add to or change in the errors reference names a code a user acts on.
6. A value the page must show (a default, a limit) is shown, and changes
   with the code that defines it (rule 8).

No page describes the change (a refactor, an internal rename): one commit
carries the trailer `Docs: none (<reason>)`. The review asks whether the
reason holds.

## 3. Keep the printed strings true

- Help text, usage banners, error messages and HTTP error bodies the
  change makes false are fixed in the same change (architecture rule 13).
- Nothing the tool prints or returns names a file path in this repository:
  an installed copy has no such file. Say the thing directly, or point at
  a website page by its full URL under
  `https://incubator.callstack.com/simlock/docs/` (rule 3).
- Moving or renaming a page updates every message that points at it:
  `rg -n 'simlock/docs/<old path>' src ui`.

## 4. Keep the wire protocol in step

A change to a contract shape (a schema, a contract type, a validator)
bumps `PROTOCOL_VERSION_RANGE` in `src/contract/protocol/protocol.ts` by one in the
same PR. A contract edit that changes no wire shape carries the trailer
`Protocol-bump: none (<reason>)` instead. `src/contract/AGENTS.md`,
"Protocol version", says what counts.

A refinement can empty a published schema while every unit test of the
contract stays green. After a schema, type or validator change, run the
tests of every surface that publishes it: MCP `tools/list`, the HTTP error
bodies, the CLI help (`toolchain.md`, "Project checks").

## 5. Keep the maintainer docs true

The manual of every module the change touches, and any doc under
`docs/internal/` it makes false, in the same change
(`always-in-scope.md` item 1). A manual gains a line only for what the
code cannot say.

## 6. Run

Run these, and no other check:

- The test files of what you changed and of each surface that publishes
  it (step 4), by their paths in one call:
  `pnpm exec vitest run --project unit <files>`.
- `pnpm test:changed`, once, when the change is complete: it runs the
  tests of every module that imports what you changed, and a caller's
  test may pin what you changed. On a contract or config file that is
  most of the suite and takes minutes; run it in the foreground and wait.
- `pnpm typecheck`.
- When the diff touches `website/`, `src/http/`, `src/contract/`,
  `src/modules/` or a module's `definition.ts`: the website build and its
  HTTP API check. The command is the row of that name under "Tests agents
  run" in `docs/internal/agent-rules/toolchain.md`.
- When a console page's look changes: the console screenshots, from the
  same table, and open the pictures the change touched.

Lint, the formatter and Fallow belong to the commit and push hooks, never
to you ("Checks agents never run" in the same file). The push hook also
runs `.agents/scripts/docs-surface-check.mjs` and
`.agents/scripts/protocol-bump-check.mjs`, and each prints what it found
missing. When you may not commit or push, those checks stay unrun; say so
in your report rather than running them by hand.
