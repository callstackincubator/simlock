// The skill that holds the steps for a path, for the two scripts that need it: edit-hook.mjs names
// the skill to an agent that edits the path, and instruction-reads.mjs counts the runs that edited
// the path without it. A skill's `description` says the same in words, for the agent that has not
// touched a file yet. `skillsFor(path)` takes a path relative to the checkout, with `/`, and
// returns one `{ skill, what }` per skill, `what` being the words that finish "<path> is ...".
import { SURFACE_PATHS } from "./surface-paths.mjs";

const EVENT_FILES =
  /^(?:src\/bus\/index\.ts|docs\/internal\/EVENTS\.md|website\/src\/content\/docs\/docs\/reference\/events\.mdx)$/;

// why: an ADR is in SURFACE_PATHS because a person reads it, not because a user meets it.
const SURFACE = SURFACE_PATHS.filter(([what]) => what !== "an ADR").map(([, pattern]) => pattern);

const SKILL_PATHS = [
  ["write-tests", "a test file", (p) => /\.(?:test|spec)\.tsx?$/.test(p)],
  ["run-slow-lane", "a slow-lane test", (p) => /^e2e\/slow-[^/]*\.test\.ts$/.test(p)],
  ["add-event", "part of the event catalog", (p) => EVENT_FILES.test(p)],
  [
    "change-public-surface",
    "a public surface file",
    (p) => !EVENT_FILES.test(p) && SURFACE.some((pattern) => pattern.test(p)),
  ],
];

export function skillsFor(path) {
  return SKILL_PATHS.filter(([, , matches]) => matches(path)).map(([skill, what]) => ({
    skill,
    what,
  }));
}
