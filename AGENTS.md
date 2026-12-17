# Simlock

Simlock leases iOS simulators and Android emulators to parallel coding agents.

## Start here

- Start with the requested skill or assignment. For work without a
  named skill or ready issue, use `route-work` before editing or filing.
- Skills own procedures. [General workers](.agents/skills/deliver/references/launch.md)
  follow their assignment, not the parent skill that launches them. If a required
  reference is missing, report the gap. Don't guess or use a different
  checkout's instructions. Use the selected [routing profile](docs/internal/T3-MODEL-ROUTING.md#2-policy-and-provider-availability)
  for all assignments, including helpers and reviews.
- For unfamiliar code use `explore-before-change`: `rg` for names,
  `pnpm exec ast-grep` for shapes. Outline files before reading in full
  and check exports before adding a helper. Read each module `AGENTS.md`
  on the path under `src/` or `ui/` before working there.

## Every change

- The first edit hook sends [shared scope](docs/internal/agent-rules/always-in-scope.md).
  Read it if missing. Open other binding rules by topic as needed.
  [Accepted ADRs](docs/internal/adr/) bind; unimplemented decisions are
  targets. Correct affected manuals and claims in the same change.
- Run only the tests in [write-tests](.agents/skills/write-tests/SKILL.md#tests-agents-run):
  usually `pnpm exec vitest run --project unit <files>` and `pnpm typecheck`.
  For behaviour imported by other modules run `pnpm test:changed` once
  when complete and wait for it. Leave lint, formatting, Fallow, dependency
  rules, direct `tsc` and the whole suite to hooks and CI. If you cannot
  commit, report those checks as unrun.
- Use `run-slow-lane` for devices. Respect host eligibility and reservations.

## Find the source

[Architecture](docs/internal/ARCHITECTURE.md) · [Flows](docs/internal/flows/) ·
[Events](docs/internal/EVENTS.md) · [Delivery](docs/internal/DELIVERY.md) ·
[Templates](docs/internal/templates/) · [Notes](.agents/memory/)

[User docs](website/src/content/docs/) live on the website (sidebar in
`website/astro.config.mjs`); [maintainer docs](docs/internal/) stay internal.
