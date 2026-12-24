---
name: add-module-or-driver
description: Add a new component to simlock's source — a module directory under `src/`, a port for an external API, a platform driver, an optional module an operator turns on under `capabilities`, or an extension point with a registry — with its surface, its dependency direction, its manual and its place in the architecture map. Use when a change creates a directory under `src/`, grows a module's `index.ts`, needs `fs`, a child process, a clock, the network or a new package, adds a second implementation of something, or when the user says "add a module", "add a port", "add a driver", "make this pluggable" or "extract this into its own module".
---

# Add a module, a port, a driver or an extension point

Every component here is entered through one file and depends in one
direction, and lint and repo tests fail a change that breaks either. The
steps below are the order that keeps those checks green; each names the
rule behind it, in `docs/internal/agent-rules/architecture.md` unless
another file is named. Open a rule in full when a step does not settle
your case: `sed -n '/^<n>\. /,/^<n+1>\. /p' docs/internal/agent-rules/architecture.md`.

## 1. Which one is it?

| You need                                                        | It is              | Go to     |
| --------------------------------------------------------------- | ------------------ | --------- |
| `fs`, a child process, a clock, a timer, the network, a package | a port             | 3         |
| A distinct functionality with its own state or rules            | a module           | 2         |
| Something a daemon runs only when an operator turns it on       | an optional module | 2, then 4 |
| A new platform's devices                                        | a driver           | 5         |
| Another way to make one platform's devices (an engine, a host)  | a backend          | 5a        |
| A second implementation of a policy, a strategy or a format     | an extension point | 6         |

One implementation and none named in an accepted ADR or the spec: write a
plain module and no interface. An interface with one implementation is a
guess the second one usually proves wrong (rule 19).

Before writing a helper or a module, list what exists: `pnpm exec ast-grep
outline <dir> --items exports`, and the Modules table of
`docs/internal/ARCHITECTURE.md`.

## 2. A module

1. **Create its files with one command.**
   `node .agents/scripts/new-module.mjs <name> "<what the module does>"`
   writes `src/<name>/index.ts`, the manual with its `Does:` line, the
   `CLAUDE.md` beside it and the module's row in the Modules table of
   `docs/internal/ARCHITECTURE.md`. `src/docs-manuals.repo.test.ts` fails
   without any of them. The command makes a directory directly under
   `src/` and refuses a name that exists. The directory with its
   `index.ts` is a component: nothing outside imports a file inside it,
   and its fakes and test wiring go in `testing.ts` (rule 14).
2. **The index exports a factory and types.** The factory takes the
   module's dependencies and returns a handle holding what a host plugs
   in; it never exports the classes it is built from. The test: the
   composition root imports only the factory and those types (rule 18).
   A module that imports nothing and that no host wires exports its pure
   functions directly.
3. **Dependencies point from the optional to the required.** Nothing the
   lease transaction needs imports, calls or holds a port to something
   optional. When the required side must call the new module, the required
   side declares the interface and exports it; the new module implements
   it (rule 15). Two components never import each other, directly or
   through a third.
4. **A boundary the module must keep is held by lint.** What it must
   never import, or what must never import it, is a rule in
   `.dependency-cruiser.mjs` with its row in the Dependencies table of
   `docs/internal/ARCHITECTURE.md`, as the existing modules have. The
   lists of known violations and known cycles only shrink.
5. **A tunable decision is a pure function**, with the executor that acts
   on it beside it (rule 16).
6. **Its manual.** The command wrote the `Does:` line. Add, in the shape
   of `docs/internal/templates/manual.md`, only what a change must not
   break and the code does not show; a module with no such rule keeps the
   one line. The same sentence is the module's row in the Modules table:
   change both together.
7. **Fallow.** A module that its own test imports needs no entry. Only a
   file nothing imports at all, not even a test (an entry point, a module
   loaded by path), and a dependency nothing imports, get an entry in
   `.fallowrc.json`. Do not run Fallow to find out: the push hook runs it
   and prints the entry it wants.
8. **Tests through the surface**: the `write-tests` skill.

## 3. A port

Application code never imports `fs` or `child_process`, and never calls
`Date.now()` or `setTimeout`: lint and a repo test fail it. Follow "Adding an external
API" in `src/ports/AGENTS.md`: the interface, the Node adapter and the
fake in one file, every wait bounded (rule 11), the adapter built once in
the composition root. Callers take the interface, and their tests pass the
fake (rule 9).

## 4. An optional module

A module under step 2, plus the contract in `src/modules/AGENTS.md`:

- It is on only under `capabilities.<name>.enabled`. Off, nothing of it is
  loaded.
- Its `definition.ts` is a plain-data descriptor (`<m>Descriptor`) that
  loads no module code, not even by dynamic import, because the CLI reads
  the registry only for each module's config
  (`src/module-registry/AGENTS.md`). Its loaders live in `module.ts`
  (`<m>Module`), which the module's index exports. The registry gains one
  entry in each list: the descriptor in `module-registry/index.ts` and the
  module in `module-registry/loaders/index.ts`, in the same order.
- Core, leasing, drivers, the gateway and the contract import nothing from
  it.
- Its config keys, routes and capability are public surface: the
  `change-public-surface` skill.

## 5. A driver

A new driver changes no file of the core. If it needs a core edit, the
`Driver` interface has leaked: fix the interface, never special-case the
core (rules 1 to 3).

- `src/drivers/AGENTS.md` lists what the core may assume of a driver and
  what every driver keeps: the owned root, every command scoped to it,
  data that stays opaque to the core.
- A driver imports only `driver-api`, ports and `shared` (and the drivers'
  `device-root/` child). Its facts reach the bus through constructor callbacks.
- Its settings are keys in its definition file, and it adds its entry to
  the registry: `src/driver-registry/AGENTS.md`.
- No platform concept (a UDID, an AVD, an adb serial) appears outside its
  directory, in code or in config (rule 2).

## 5a. A backend of a platform

A backend is one `BackendModule` (`driver-api/backend.ts`) that the
platform's one driver (`src/drivers/platform/`, ADR 0131) loads. The
platform driver names no backend: a new one touches its own folder,
its registration lines, its row in the architecture map and any new shared
service (below), and no other code.

- Its folder is `src/drivers/<platform>/backends/<id>/`, entered through its `index.ts`,
  which exports the module, with an `AGENTS.md` and the `CLAUDE.md` beside it
  (step 2, 6). Code that is useless without this backend goes there; code
  that several use goes beside `backends/`. `definition.ts` holds the `BackendDefinition`
  (id, platform, `default`, and `virtual`, present only when the backend
  has a virtual part: its image-tag flag and its component ids; a backend
  with phones alone has no `virtual`; `deviceNoun` words a device of it in a
  refusal that names none, as "a Redroid device") and imports none of the folder's
  code, so the config and the CLI load it alone.
- The module holds `open(services)`, which starts the backend, and what
  the backend adds of its own: its `tables`, its `data` for `driverData`,
  its `prerequisites`. It takes the driver's services by name
  (`src/drivers/<platform>/services.ts`), so a new shared thing is a new
  named service, and it never imports another backend.
- The registration lines: the platform's module list (`src/drivers/<platform>/modules.ts`, for Android or iOS),
  the registry's `backendDefinitions` (`src/driver-registry/index.ts`), a backend with phones alone
  too (`adb` and `devicectl` are there; only one with a virtual part may be listed in `<platform>.virtualDevices` or is reserved as a tag),
  and the config entry in the same registry when it has settings.
- Link its `AGENTS.md` from `docs/internal/ARCHITECTURE.md`; `src/docs-manuals.repo.test.ts` fails without it.
- Prove it with a `backend-contract.test.ts` in its folder, which runs
  `backendContract` (`src/driver-api/testing.ts`) for the parts it has, as
  the backends there do. `src/daemon/platform-backends.test.ts` shows, with
  a test backend it injects, that a module is enough to lease a device; it
  does not read the registration lines, so lease from the new backend once
  too. A new backend that needs other code edited has found a leak in the
  contract, except for the id list below and a new shared service: its line
  in `services.ts` and where the platform's `index.ts` makes it.
- Four checks fail and name the file: `src/backend-names.repo.test.ts` (the
  id is written outside the backends' folders, the registration lines and
  the schema files; add the new id to one of its two lists. An id in
  `NAMED_ANYWHERE`, as `redroid`, is found in any quoted form; use it unless
  the word means something else too. The other list finds only a comparison with
  or an assignment to a `backend`: `["avd"].includes(backend)` passes) and the dependency rules
  `backends-not-each-other`, `backend-by-its-index` and
  `definition-is-light`.

## 6. An extension point

Every extension point has the same shape (rule 20). The host that owns it
declares:

- a definition type, `<Thing>Definition`: `name`, its config schema and
  defaults, and `create`;
- one registry keyed by name, with the config and wire enums of names
  derived from it, or checked against it by a test where a boundary
  forbids the import;
- one directory per implementation, entered through its `index.ts`;
- one conformance suite that every registered implementation runs.

The host never names an implementation: no `kind === "<name>"`, no union
of implementation names. The test: a new implementation changes no file
of the host (rule 21).

Copy the nearest precedent rather than inventing a shape:
`src/core/capacity/strategies/`, `src/auth/strategies/` ("Adding a
strategy" in `src/auth/AGENTS.md`), `src/alerts/formats/`,
`src/history/projections/`.

## 7. Run

Run these, and no other check:

- the new module's tests: `pnpm exec vitest run --project unit src/<name>`;
- `pnpm exec vitest run --project unit src/docs-manuals.repo.test.ts`;
- `pnpm typecheck`.

Lint, the formatter, Fallow and the dependency rules belong to the commit
and push hooks, never to you (`toolchain.md`, "Checks agents never run"):
their errors show in the commit or push output. When you may not commit,
they stay unrun; say so in your report rather than running them by hand.
