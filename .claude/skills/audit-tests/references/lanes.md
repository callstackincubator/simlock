# Audit tests: lane scan

Classify each test by the path it must exercise. Keep the fastest lane
that preserves the user action, real wiring and observable outcome.
Read only: edit no repository file and run nothing but `rg`,
`ast-grep` and `git log`. Write your answer to the output file you are
given. Rules: `docs/internal/agent-rules/testing.md` rules 2, 3 and 7.

Read each file whole, then the helpers it calls, then the source its
assertions depend on. Class every test, not only candidates.

In an `e2e/slow-*` file:

- `R`: reads a real device (simctl, adb, devicectl, a snapshot, a screenshot,
  a stream, an app on it) or proves a real driver boots, installs or ends one.
- `S`: needs the real daemon, CLI or host, but no device fact.
- `M`: one module's rule (a queue, a limit, a refusal, a parse), seen through
  a real device only because the file leases one.

In any other `e2e/*.test.ts` file:

- `P`: a path across processes or modules (exit codes, stderr contract, MCP
  framing, restart, kill, a gateway and its worker).
- `W`: wiring: a route, command or flag reaches the module that answers it.
- `L`: only a module rule. A test that would catch a disconnected
  command, lost argument, bad response or failed recovery is `W` or `P`,
  even if a unit test checks the same value.

For `S`, `M` and `L`, name:

- `guard`: one source line (`src/...:<n>`) whose one-line change breaks the
  claim, and the change.
- `twin`: an existing unit test (`<file>:<line> <title>`) that already asserts
  the same rule, or `null`. Search for it: `rg` the rule's error code, field or
  function in `src/**/*.test.ts`.

A test a `fix` commit added (`git log --format=%s -S'<title>' -- <file>`)
gets `"fix":true`.

Output, one JSON object per line and nothing else:

{"file":"<path>","line":<n>,"title":"<exact title>","class":"R|S|M|P|W|L","guard":"<src file:line: the change, or null>","twin":"<file:line title, or null>","fix":<bool>,"why":"<at most 25 words>"}

Reply with the commit, the files fully read, and the count per class.
