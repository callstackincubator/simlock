# Test support

Does: test-only helpers shared across modules; excluded from the build.

## Rules

- `imports.ts` is the one import scanner: static, side-effect, re-export and dynamic imports,
  comments stripped, specifiers normalized to `src/`. A boundary test uses it; it does not parse
  imports by itself.
- A repo-wide grep over source runs on `blankSource` output: it blanks comments (and with
  `strings`, string and template text) and keeps every newline, so a match is code, at the
  right line.
- `promiseState` reads whether a promise settled without awaiting it, so a broken timer fails
  on an assertion, not a test timeout.
- A test builds an event's payload with `events.ts` (`eventPayload`, `businessEvent`,
  `eventEnvelope`) and names only the fields it depends on, so a required field added to
  `EventMap` changes only the defaults there. A wire-shape test or a malformed payload is
  written by hand.
