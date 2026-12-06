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
- A daemon a test starts spreads `hostFakes()` in first, so it reads nothing of this machine and
  starts no process; `src/daemon/test-daemons-host-readers.test.ts` fails a start that names
  neither it nor each port. A test that runs a real command passes `processRunner` after the
  spread and turns `capabilities.fseventsd` off.
- `real-processes.ts` is a setup file of the unit and console DOM lanes. It refuses a process that
  product code starts in a test file naming neither `NodeProcessRunner` nor
  `allowRealProcesses()`, and fails that test by name. Test code that calls `node:child_process`
  itself is let through.
