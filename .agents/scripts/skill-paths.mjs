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

const TEST = /\.(?:test|spec)\.tsx?$/;

const SKILL_PATHS = [
  ["write-tests", "a test file", (p) => TEST.test(p)],
  ["run-slow-lane", "a slow-lane test", (p) => /^e2e\/slow-[^/]*\.test\.ts$/.test(p)],
  ["add-event", "part of the event catalog", (p) => EVENT_FILES.test(p)],
  [
    "change-public-surface",
    "a public surface file",
    (p) => !EVENT_FILES.test(p) && SURFACE.some((pattern) => pattern.test(p)),
  ],
  [
    "console-design",
    "part of the console's look",
    (p) =>
      p === "docs/internal/DESIGN.md" ||
      (/^ui\/src\/(?:ds|screens)\/.+\.(?:css|tsx)$/.test(p) && !TEST.test(p)),
  ],
  [
    "brand-visuals",
    "a brand visual",
    (p) =>
      p === "docs/internal/BRAND.md" ||
      p === "website/og/og.html" ||
      /^website\/src\/(?!content\/)/.test(p),
  ],
  [
    "write-user-docs",
    "user-facing documentation",
    (p) =>
      /^website\/src\/content\/docs\/.+\.mdx?$/.test(p) ||
      p === "README.md" ||
      /^packages\/[^/]+\/README\.md$/.test(p),
  ],
  [
    "vendor-third-party-code",
    "third-party code this repository carries",
    (p) => p === "docs/internal/VENDORED-CODE.md" || p.startsWith("vendor/"),
  ],
  [
    "change-agent-kit",
    "part of the agent kit",
    (p) =>
      /^(?:\.claude\/skills\/|\.opencode\/plugins\/|\.agents\/(?:skills|scripts)\/|docs\/internal\/agent-rules\/)/.test(
        p,
      ) ||
      [".agents/model-routing.json", ".claude/settings.json", ".github/labels.json"].includes(p),
  ],
  ["remember", "a note for later sessions", (p) => /^\.agents\/memory\/.+\.md$/.test(p)],
  ["write-adr", "an architecture decision record", (p) => /^docs\/internal\/adr\/.+\.md$/.test(p)],
];

export function skillsFor(path) {
  return SKILL_PATHS.filter(([, , matches]) => matches(path)).map(([skill, what]) => ({
    skill,
    what,
  }));
}
