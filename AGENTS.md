# Agent guide

Simlock leases iOS simulators and Android emulators to parallel coding
agents.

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
- Of the project's tests and checks, run only those under "Tests agents
  run" in [toolchain.md](docs/internal/agent-rules/toolchain.md). The
  hooks and CI run every other one.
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
| Exploring before a change         | [EXPLORATION.md](docs/internal/EXPLORATION.md)                                   |
| Issues, specs, delivery           | [DELIVERY.md](docs/internal/DELIVERY.md), [templates/](docs/internal/templates/) |
| Review protocol                   | [REVIEW.md](docs/internal/REVIEW.md)                                             |
| Business events                   | [EVENTS.md](docs/internal/EVENTS.md) (with rationale)                            |
| Console design                    | [DESIGN.md](docs/internal/DESIGN.md)                                             |
| Website and brand visuals         | [BRAND.md](docs/internal/BRAND.md)                                               |
| Third-party code                  | [VENDORED-CODE.md](docs/internal/VENDORED-CODE.md)                               |
| Post-v1 ideas (not unless asked)  | [IDEAS.md](docs/internal/IDEAS.md)                                               |
| Agents and briefs                 | `.claude/agents/`, briefs in `.agents/briefs/`                                   |

## Docs

Which doc goes where: [documentation.md](docs/internal/agent-rules/documentation.md).
End-user docs live only on the website, in
[website/src/content/docs/](website/src/content/docs/) (sidebar in
`website/astro.config.mjs`). Maintainer and agent docs live under
[docs/internal/](docs/internal/) (table above).
