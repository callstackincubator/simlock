import { describe, expect, it } from "vitest";

import {
  FEATURE,
  SOCKET_TASK,
  TASK,
  WORLD,
  lintFeature,
  lintTask,
  swap,
} from "./test-spec-lint.js";

const UNUSED = swap("| `registry +1` | #100 | #102 |", "| `registry +1` | #100 | — |")(FEATURE);

const socket = (files: string, line = "- #100") => ({
  body: `### Modules touched\n\n${files}\n\n${SOCKET_TASK.replace("- #100", line)}`,
});

const EDGE =
  "B 102 Depends on: #100 provides no row #102 uses and shares no file under Modules touched; add `because: <symbol or file>` to the line, or drop it";

const OTHER = {
  300: {
    body: "## Interfaces\n\n| Id | What | Task |\n| -- | -- | -- |\n| I1 | `ping` bumps the protocol by one | #301 |\n",
  },
  301: { labels: ["task:ready"], parent: 300, body: "## Depends on\n" },
};

const PAIR =
  "B 102 Depends on: #102 and #301 both bump the protocol and neither depends on the other; put one under the other's Depends on";

describe("spec-lint.mjs on the order of a feature's tasks", () => {
  it("orders a journey protocol change against ready work in either format", () => {
    const task = { ...WORLD[102], body: "## Journey\nAdding ping bumps the protocol by one." };
    const feature = `Request: none
## Journey
A client pings a worker.
## Out of scope
none
## Completion conditions
- The worker replies.
## Decisions
none
## Open questions
none

*Written by an agent.*`;
    const world = { ...WORLD, ...OTHER, 102: task };
    expect(lintFeature(feature, world).lines).toContain(PAIR);
    const outside = { 300: { body: feature }, 301: { ...OTHER[301], body: task.body } };
    expect(lintFeature(FEATURE, { ...WORLD, ...outside }).lines).toContain(PAIR);
    const ordered = { ...task, body: task.body + "\n## Depends on\n- #301 because: protocol" };
    expect(lintFeature(feature, { ...world, 102: ordered }).status).toBe(0);
  });

  it.each([
    ["names only a file the other does not", "- `src/http/app.ts`", "- #100", [EDGE]],
    ["shares a file", "- `src/core/config/config.ts`, `loadConfig`", "- #100", []],
    ["names a file under a folder the other names", "- `core/config/config.ts`", "- #100", []],
    ["gives a reason", "- `src/http/app.ts`", "- #100 because: `loadConfig`", []],
  ])(
    "a Depends on line whose task provides no row the dependant uses, when the dependant %s",
    (_n, files, line, blocking) => {
      const result = lintFeature(UNUSED, { ...WORLD, 102: socket(files, line) });

      expect(result.lines.filter((l) => l.startsWith("B "))).toEqual(blocking);
    },
  );

  it("blocks a Depends on line between tasks that share only a registry file", () => {
    const registry = "- `src/contract/protocol.ts`";
    const world = {
      ...WORLD,
      100: {
        ...WORLD[100],
        body: swap(
          "- `src/core/config/config.ts`",
          `${registry}\n- \`src/core/config/config.ts\``,
        )(TASK),
      },
      102: socket(`- \`src/http/app.ts\`\n${registry}`),
    };

    expect(lintFeature(UNUSED, world).lines).toContain(EDGE);
  });

  it("passes a Depends on line that a Stored state or Interfaces row's Used by explains", () => {
    expect(lintFeature(FEATURE, { ...WORLD, 102: socket("- `src/http/app.ts`") }).status).toBe(0);
  });

  it.each([
    ["an open ready task of another feature", {}, [PAIR]],
    [
      "one that depends on this feature's task",
      { 301: { ...OTHER[301], body: "## Depends on\n\n- #102\n" } },
      [],
    ],
    ["a draft", { 301: { ...OTHER[301], labels: ["task:draft"] } }, []],
  ])(
    "blocks two tasks that both bump the protocol with no Depends on path, not %s",
    (_n, change, blocking) => {
      const result = lintFeature(FEATURE, { ...WORLD, ...OTHER, ...change });

      expect(result.lines.filter((l) => l.includes("bump the protocol"))).toEqual(blocking);
    },
  );
});

describe("spec-lint.mjs on a task's Done when commands", () => {
  it.each([
    [
      "a check agents never run, with arguments",
      "`pnpm test src/stream` passes",
      "`pnpm test src/stream` is a check agents never run",
    ],
    [
      "a command toolchain.md does not name",
      "`pnpm test:unit` passes",
      "`pnpm test:unit` is not listed in write-tests or toolchain.md",
    ],
  ])("blocks %s", (_n, line, fault) => {
    const result = lintTask(swap("- `pnpm test:changed` passes.", `- ${line}.`)(TASK));

    expect(result.lines).toContain(
      `B 100 Done when: ${fault}; name a command from the write-tests skill's "Tests agents run"`,
    );
  });

  it("passes a listed command, a check CI runs named bare, and the website build chain", () => {
    const lines = [
      "`pnpm exec vitest run --project unit src/core/config/config.test.ts` passes",
      "`pnpm check` passes in CI",
      "`pnpm --dir website install && pnpm --dir website build && node website/scripts/check-openapi.mjs` passes",
    ];
    const body = swap(
      "- `pnpm test:changed` passes.",
      lines.map((l) => `- ${l}.`).join("\n"),
    )(TASK);

    expect(lintTask(body).status).toBe(0);
  });
});
