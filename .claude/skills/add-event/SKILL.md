---
name: add-event
description: Add, rename or change a business event on the daemon's event bus — name it, shape its payload, declare it, emit it after the commit, and document it in both event catalogs. Use when a change adds an event, adds or changes a payload field, renames an event, moves where one is emitted, or when the user says "add an event", "emit an event when ..." or "this should show up in `simlock events`".
---

# Add or change an event

An event is a fact that already happened, read by people (`simlock
events`), by the console, by webhook destinations and by the usage figures
derived from the event history. Its name and payload are a public
contract, so the code, both catalogs and the tests change together. The
rules are `docs/internal/agent-rules/events.md`; each step cites the one
that binds it.

## 1. Is it an event?

- It is a fact, never a command. A name that reads as an instruction
  (`cleanup.run`, `device.delete`) is a function call wearing a costume:
  call the function (rule 2).
- It is for observers. A step of a workflow (request, queue, provision,
  grant) is a direct call, never an event handler, and no emitter waits
  for a handler (rule 4, architecture rule 5).
- Search the catalog first: `rg -n '<subject>\.' docs/internal/EVENTS.md`.
  An existing event that states the same fact gains a field instead.

## 2. Name it and shape the payload

- The name is `subject.past-tense-fact`, lowercase and dot-separated. The
  subject is the entity the fact is about, not the module that emits it
  (rule 1).
- The payload is self-contained: the ids and fields a consumer needs, so
  no handler queries state that may have moved on (rule 6).
- A payload changes additively only. Removing a field, renaming one or
  making a required one optional needs an accepted ADR that takes the
  exception, and a note in the catalog's header as the earlier ones have
  (rule 6). Stop and ask when no ADR does.

## 3. Declare it

Follow "Adding an event" in `src/bus/AGENTS.md`: the name and payload type
in `EventMap`, a default for each required field in
`src/test-support/events.ts`, and the name in the test's list. A new
required field changes that default and no test fixture. `src/bus/index.test.ts`
fails when a name breaks the pattern, or when either catalog's names
differ from that list.

## 4. Emit it

- From the module that commits the change, after the commit that made it
  true. No handler ever sees uncommitted state (rule 3).
- A driver never touches the bus: its fact reaches it through a
  constructor callback (`src/drivers/AGENTS.md`).
- The test: one at the emitting module's surface that goes red when the
  emit is deleted, asserting the payload against literals (the
  `write-tests` skill).

## 5. Document it, in the same change

- A row in `docs/internal/EVENTS.md`: name, payload, emission point,
  emitter, status, with the ADR or issue behind a field.
- A row in `website/src/content/docs/docs/reference/events.mdx`: the same
  fact for a user, with no ADR, no issue number and no path into this
  repository (rule 8, documentation rules 2 and 4).
- A page that walks through a feature the event belongs to mentions it
  where a reader would look for it (documentation rule 9).

## 6. Check who reads it

`rg -n '"<event name>"' src ui` lists the readers of a changed event. For
a new one, decide whether each of these should read it, and say so in the
PR when the answer is not obvious:

- the console's stale-key map (`ui/AGENTS.md`, "Reads");
- the alerts a gateway sends (`src/alerts/AGENTS.md`);
- the usage projection over the history (`src/history/AGENTS.md`).

## 7. Run

Run these, and no other check:

- `pnpm exec vitest run --project unit src/bus/index.test.ts` and the
  emitting module's test file;
- `pnpm typecheck`;
- `pnpm test:changed`, once, when the change is complete. A test that
  asserts an emitted payload whole pins the old shape and is this
  change's to bring up to date. It runs most of the
  suite and takes minutes; run it in the foreground and wait. A test
  that fails there and passes when run by its own path timed out under
  load: say so, and do not call a failure a timeout without that rerun.

Lint, the formatter and Fallow belong to the commit and push hooks, never
to you. The push hook also runs `.agents/scripts/docs-surface-check.mjs`,
which fails a change to `EventMap` that changes no website page.
