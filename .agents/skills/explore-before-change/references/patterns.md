# Pattern traps

The tool guard refuses the main session, a `spec-checker` and a
`spec-explorer` a read of more than 400 lines of one code file in one go,
and its refusal names the outline command (the header of
`.agents/scripts/tool-guard.mjs`, "whole file").

A zero result proves nothing until the same pattern or rule matches a
sample file that holds the shape, and a count is trusted only after a
broader search (the bare call, or grep) shows what it left out. Traps,
each measured on this repo:

- A pattern matches whole nodes. `new Promise($$$)` skips `new
  Promise<void>(…)`; match on `kind` with `has`, or write each spelling.
- `async` and `await` are not kinds; match them with `regex`.
- `try { $$$ } catch ($E) {}` misses `catch {}` and matches a catch that
  holds only a comment.
- `has` with `field: attribute` checks only an element's first JSX
  attribute; drop `field` for a list of children.
- `has` also sees punctuation, so `not: { has: { regex: "." } }` matches
  no block.
- `.ts` files parse as `ts` and `.tsx` as `tsx`; a JSX kind in a `ts` rule
  is an error.

A shape that is a rule of this repository is a file under
`.agents/test-shapes/`, which the test lint runs (the header of
`.agents/scripts/test-shapes.mjs`); `src/test-shapes.test.ts` holds a
fixture for each.
