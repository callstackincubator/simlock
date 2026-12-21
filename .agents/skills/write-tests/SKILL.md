---
name: write-tests
description: Write, change or review a test in this repository — decide whether a new test is needed, pick its seam and lane, make the title a claim the body proves, watch it fail, and run it with the right command. Use when adding or editing any `*.test.ts`, `*.dom.test.tsx`, `*.timing.test.ts`, `*.pin.test.ts` or `e2e/` test file, when a change adds behaviour a caller can see, when a test flakes, or when the user says "add a test", "cover this", "test this" or "why is this test flaky".
---

# Write a test

A test here is a claim about behaviour that outlives its author, and a cost
every later change pays. So the suite holds the fewest tests that prove the
behaviour, and a green test that cannot fail is the defect reviews find
most often. The rules are `docs/internal/agent-rules/testing.md`; the
review judges every test by them. The steps below are their short form, in
the order you act. Open a rule in full when a step does not settle your
case: `sed -n '/^<n>\. /,/^<n+1>\. /p' docs/internal/agent-rules/testing.md`.

## 1. Is a new test needed?

- Name the user action, expected outcome and a realistic failure. Include
  distinct errors, recovery and effects on later requests (rule 3).
- Search across lanes. Run and cite an existing test that would catch
  that failure. Otherwise extend the closest scenario. One journey may
  prove several spec lines. Add a test only for a distinct risk it misses
  (rule 7). Skip simple helpers and intermediate steps it already covers.
- A property every instance shares (every event, every error body, every
  command) is one test over every instance, never one per instance (rule
  8). A log line is tested only when the user docs describe it.
- For a defect found in a PR, reuse or extend the nearest scenario. A bug that reached `main` keeps its reproduction as its regression
  test (rule 9).
- Write none, or extend another, when the test (rule 11):
  - repeats a behaviour in another role ("through a gateway") that only
    forwards, or in a state or row that takes the same branch;
  - copies a check every route or command shares;
  - counts calls, or shows one was not made, where the call is not the harm;
  - restates a default or a message;
  - tests a library, a test helper or a check that runs on every commit;
  - covers one more interleaving with the same outcome.

## 2. Pick the level and the seam

Prefer fast integration through real collaborators. Fake external ports.
An in-process route, tool or daemon test in the Vitest `unit` project can
exercise a complete journey. Pick by what runs, regardless of lane name.

| The claim                                                               | Level                            | File                                     |
| ----------------------------------------------------------------------- | -------------------------------- | ---------------------------------------- |
| API or tool request and its effect on the next action                   | in-process integration           | `*.test.ts`                              |
| What a console user can do                                              | the whole `App` in a DOM         | `ui/**/*.dom.test.tsx`                   |
| CLI output, wire format or process wiring                               | fast e2e with the platform faked | `e2e/*.test.ts`                          |
| Distinct risks hard to reach above, such as parsing boundaries or races | focused module test              | `*.test.ts` beside the code              |
| Reading external output                                                 | recording of the real tool       | fixture test                             |
| A bound on real time                                                    | timing project                   | `*.timing.test.ts`                       |
| Real device behaviour                                                   | slow lane                        | `e2e/slow-*.test.ts` via `run-slow-lane` |

The seam is the highest one that can see the behaviour: a command, a
route, a tool call, or the module's `index.ts` (rules 3 and 6). A test of
an internal file earns its place only for pure logic with many cases, an
ordering the surface cannot force, or a part of a decomposed module, and
says which in a `why:` comment above its `describe`. In the strict areas
(`toolchain.md`, "Project checks") a path no journey exposes also has a
test when losing it does one of the harms rule 3 lists. Name the harm;
without one, write no test.

The module's manual (`src/<module>/AGENTS.md`, `ui/AGENTS.md`) says how its
tests are built: the fakes, the helpers, what stays in another lane.

## 3. Write it

- The title is the claim, and the body proves every clause of it. Cases
  that differ only in data are one table in one test (rule 1).
- A test that an input is refused starts from an input that is accepted,
  asserts that, then changes one thing (rule 2).
- Assert on what the module does to a port, never on the exact sequence of
  calls unless the order is the claim. Internal state is proved by what
  happens next: "the slot is freed" is "a later request at the limit is
  granted" (rule 6).
- Never assert an exact count of things the test does not own: pending
  timers, calls, events (rule 2).
- Never assert a deadline, a duration, a throughput or a frame time
  without a fake clock. A bound on real time goes in a `*.timing.test.ts`
  file or the slow lane; it is how most flaky tests here were written
  (rule 5).
- Never sleep before an assertion, pick a port to bind later, or step a
  fake clock a fixed number of turns at a time: wait for the event, use
  `startOnFreePort`, use `advanceUntil` from `src/test-support/`. A
  timeout above the lane's 20 s says why. The test lint fails each and
  names the fix; a `why:` directly above excuses one that is right
  (rule 5).
- A test that enforces a boundary or an invariant looks everywhere the
  rule covers, not only where this change touched (rule 4).
- A unit test file shares its worker with other files unless it calls
  `vi.mock` or `vi.doMock` (`toolchain.md`, "Project checks"). State a
  helper module keeps outlives the file: empty it per test, with
  `onTestFinished` where the helper makes it or a `beforeEach` in each
  file, never with a hook the helper registers when it loads.
- Waste no time (rule 11). Over 300 ms in the unit lane or 5 s in e2e,
  look for one of these:
  - a poll for what a promise already answers: await the promise;
  - a real timeout waited out: pass a short bound;
  - a wait to prove nothing happened: drive the clock past it;
  - a `sleep` in the test's own child: wait for its first output;
  - `server.close()` with sockets open: add `closeAllConnections()`;
  - a daemon, process or page per row: start one and loop the rows;
  - an e2e case for a variant: move it to the in-process test.
- The claim goes in the title, never in a comment. A comment starts with
  `why:` or the commit hook rejects it (architecture rule 17).

Then read rule 10, "The usual ways an assertion cannot fail", and check
the test against each entry: `sed -n '/^10\. /,$p'
docs/internal/agent-rules/testing.md`.

## 4. Watch it fail, then run it

For a new or strengthened test, observe the missing behaviour or
reproduce the fault on a named assertion. If already green, temporarily
break the behaviour, check that assertion fails and restore the code.
A typo, thrown stub or timeout proves nothing (rule 2).

When the code you changed is imported by other modules, run
`pnpm test:changed` once the change is complete: a caller's test may pin
the behaviour you changed, and it is this change's to bring up to date.

## Tests agents run

| What                                                        | Command                                                                                            |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Unit tests that import what the branch changed              | `pnpm test:changed`                                                                                |
| One unit test file                                          | `pnpm exec vitest run --project unit <file>`                                                       |
| Types across the project, before a commit                   | `pnpm typecheck`                                                                                   |
| One console DOM test file (`*.dom.test.tsx`)                | `pnpm exec vitest run --project ui-dom <file>`                                                     |
| One timing file (`*.timing.test.ts`)                        | `pnpm exec vitest run --project timing <file>`                                                     |
| Fast e2e files (builds first)                               | `pnpm test:e2e <files>`                                                                            |
| Fleet-window lane against an older ref (a build of the ref) | `FLEET_WINDOW_REF=<ref> pnpm test:fleet-window`                                                    |
| Console specs the diff touched, Chromium only (1)           | `pnpm test:console --project=chromium <spec files>`                                                |
| Console screenshots, when a page's look changes (3)         | `pnpm console:screenshots`                                                                         |
| Website build and its HTTP API check (2)                    | `pnpm --dir website install && pnpm --dir website build && node website/scripts/check-openapi.mjs` |

Keep a long run's whole output and read it from the file, so a failure
that scrolled past never costs a second run:
`pnpm test:changed > <scratch>/changed.log 2>&1; tail -40 <scratch>/changed.log`,
then `rg -n 'FAIL|Error' <scratch>/changed.log`. After a fix rerun only the
files that failed.

`pnpm test:changed` waits its turn behind another such run by this user on
the machine, in any checkout, and prints whose pid and directory it waits
for, at once and then about every 30 s (`scripts/test-queue.mjs`; its header
gives the bound and the off switch).

(1) Only when the diff touches `ui/`, `e2e/console/`, `src/http/` or
`src/contract/`, and only the spec files it changed or whose page it
changes; CI runs the whole lane. A page's behaviour is a DOM test, which
`pnpm test:changed` runs; this lane holds what needs a real daemon or
browser engine. Always with a spec file, in the foreground; the tool guard
sets `timeout: 600000` on a sub-agent's test run.

(2) Only when the diff touches `website/`, `src/http/`, `src/contract/`,
`src/modules/` or a module's `definition.ts`.

(3) Writes `docs/internal/console-redesign/current/*.png` from the fixture
pages; it compares nothing. Open the pictures the change touched.

## Never

- Never run a check under "Checks agents never run" in `toolchain.md`
  (`pnpm check`, `pnpm test`, `pnpm lint`, ...), nor the tool behind one.
  The commit hook, the push hook and CI run them, and their errors show in
  the commit or push output.
- Never run vitest on an `e2e/slow-*` file. The slow lane runs only through
  its script: the `run-slow-lane` skill.
- Never skip, disable or quarantine a test to get to green, and never
  weaken an assertion to make it pass.

## A flaky or failing test you did not touch

"Probably unrelated" and "it passed when I re-ran it" are guesses (rule 5).

1. An open issue labelled `flaky-test` names the test by file and title:
   link the issue in the PR and go on.
2. None does: check out the base commit and run the same test. It fails
   there too: it is not yours to fix in this change; open a `bug:new`
   issue with the `flaky-test` label. It passes there: the failure is
   yours.

## A pin

A `*.pin.test.ts` file records what code does today so a refactor can show
it changed nothing, and the refactor's PR deletes it before merge. Only
rule 2 binds a pin (delivery rule 18).
