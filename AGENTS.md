# Agent guide

Simlock leases iOS simulators and Android emulators to parallel coding
agents.

## Starting work

Asked for work that no skill and no ready issue names ("add", "change",
"fix", "improve", "do #N"): load the `route-work` skill before the first
edit or issue. It sorts the work into its lane (feature, small change,
bug, refactor, agent kit, upkeep) and starts that lane's skill; a small
change needs no issue and no spec session
([delivery rule 19](docs/internal/agent-rules/delivery.md)). A pipeline
role and a routine are in their lane already.

## Every change

- [always-in-scope.md](docs/internal/agent-rules/always-in-scope.md) is
  what any change includes without being asked. A hook sends it with your
  first edit; read it then if none did. The other files under
  [docs/internal/agent-rules/](docs/internal/agent-rules/) bind every
  change too, but open one only when your task's instructions, a brief or
  a finding name it.
- Touching `src/` or `ui/`: read the `AGENTS.md` of every module directory
  on the path (a hook sends each one the first time a call names a file
  there). A change that makes a manual false fixes it.
- Run only the tests under "Tests agents run" in
  [toolchain.md](docs/internal/agent-rules/toolchain.md). The usual ones:
  the test files of what you changed, with
  `pnpm exec vitest run --project unit <files>`, and `pnpm typecheck`.
  When the change alters how code that other modules import behaves, also
  `pnpm test:changed`, once, when the change is complete: a caller's test
  may pin the old behaviour. On a widely imported file it runs most of
  the suite and takes minutes; wait for it.
  Never run lint, the formatter, Fallow, the dependency rules, `tsc` or
  the whole suite by hand: the commit hook, the push hook and CI run
  them. When you may not commit, they stay unrun; say so.
- Accepted ADRs under [docs/internal/adr/](docs/internal/adr/) bind; one
  marked _Accepted — not yet implemented_ is the target: build toward it,
  and never "fix" docs that describe it (ADRs 0004, 0005) back to today's
  code.

## Pipeline roles

Each pipeline role (orchestrator, implementer, reviewer and its lenses,
spec writer) takes its files from its own definition and from the hook
that adds its brief or the review protocol to its prompt.
One hop: nothing a role must obey on every run sits a link further away,
and a session in none of those roles opens none of those files.

## On Codex and Antigravity

Both read this file and the same skills. Which guards run there, what a
skill's Claude Code tool names mean and what does not work yet:
[toolchain.md, Codex](docs/internal/agent-rules/toolchain.md#codex) and
[Antigravity](docs/internal/agent-rules/toolchain.md#antigravity).

## Code search

Search for a code shape (a call form, a construct, a helper's body written
again) with `ast-grep`, not grep; grep finds names and text. Before writing
a helper, list what the modules already export. Outline a file before
reading it in full. Commands and traps: [toolchain.md, Code
search](docs/internal/agent-rules/toolchain.md#code-search).

## Reference

Nothing here is required reading. Open a row only when the task is about
what it names.

| Need                              | Read                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------- |
| Architecture, modules, boundaries | [ARCHITECTURE.md](docs/internal/ARCHITECTURE.md)                                 |
| Paths across modules              | [flows/](docs/internal/flows/)                                                   |
| Issues, specs, delivery           | [DELIVERY.md](docs/internal/DELIVERY.md), [templates/](docs/internal/templates/) |
| Review protocol                   | [REVIEW.md](docs/internal/REVIEW.md)                                             |
| Business events                   | [EVENTS.md](docs/internal/EVENTS.md) (with rationale)                            |
| Post-v1 ideas (not unless asked)  | [IDEAS.md](docs/internal/IDEAS.md)                                               |
| Facts earlier sessions wrote down | `.agents/memory/` (a hook lists them when a session starts)                      |
| Agents and briefs                 | `.claude/agents/`, briefs in `.agents/briefs/`                                   |

## Docs

Which doc goes where: [documentation.md](docs/internal/agent-rules/documentation.md).
End-user docs live only on the website, in
[website/src/content/docs/](website/src/content/docs/) (sidebar in
`website/astro.config.mjs`). Maintainer and agent docs live under
[docs/internal/](docs/internal/) (table above).
