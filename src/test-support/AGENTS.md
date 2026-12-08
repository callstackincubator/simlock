# Test support

Does: test-only helpers shared across modules; excluded from the build.

## Rules

- `imports.ts` is the one scanner for which path a file imports: static, side-effect, re-export
  and dynamic imports, comments stripped, specifiers normalized to `src/`. A boundary test uses
  it; it does not parse imports by itself. `runtime-graph.ts` is the one reader of what is
  imported at run time and under which names (a type is no edge), and of the figures worked out
  from it: `src/structure.repo.test.ts` holds the limits (ADRs 0106 and 0111).
- A repo-wide grep over source runs on `blankSource` output: it blanks comments (and with
  `strings`, string and template text) and keeps every newline, so a match is code, at the
  right line.
- `promiseState` reads whether a promise settled without awaiting it, so a broken timer fails
  on an assertion, not a test timeout.
- A daemon a test starts spreads `hostFakes()` in first, so it reads nothing of this machine and
  starts no process; `src/daemon/test-daemons-host-readers.test.ts` fails a start that names
  neither it nor each port. A test that runs a real command passes `processRunner` after the
  spread and turns `capabilities.fseventsd` off.
- A test builds an event's payload with `events.ts` (`eventPayload`, `businessEvent`,
  `eventEnvelope`) and names only the fields it depends on, so a required field added to
  `EventMap` changes only the defaults there. A wire-shape test or a malformed payload is
  written by hand.
