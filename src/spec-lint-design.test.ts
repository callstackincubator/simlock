import { describe, expect, it } from "vitest";

import {
  FEATURE,
  SHA,
  SOCKET_TASK,
  TASK,
  WORLD,
  feature,
  lintFeature,
  lintTask,
  swap,
} from "./test-spec-lint.js";

const fromRows = (body: string) => body.slice(body.indexOf("## Behaviours"));

describe("spec-lint.mjs on a task that names its parent's design rows", () => {
  it("passes when Rows holds every row the parent gives it and Tests has one line per Behaviours id", () => {
    expect(lintTask(TASK, FEATURE)).toEqual({
      status: 0,
      lines: ["spec-lint: 0 blocking, 0 notes"],
    });
  });

  it.each([
    [
      "a section of the old layout",
      swap("### Facts\n", "### Failure modes\n\nnone\n\n### Facts\n"),
      "N 100 Technical spec: `### Failure modes` is not a template section",
    ],
    [
      "no Rows section",
      swap("### Rows\n\nBehaviours: B1, B2. Stored state: S1. Existing code: X1.\n\n", ""),
      "B 100 Technical spec: `### Rows` is missing; add it",
    ],
    [
      "an id the parent does not have",
      swap("Existing code: X1.", "Existing code: X9."),
      "B 100 Rows: X9 is no row of the parent; fix the id",
    ],
    [
      "a row the parent gives it left out",
      swap("Stored state: S1. ", ""),
      "B 100 Rows: the parent gives S1 to this task; list it",
    ],
    [
      "a Tests line with no id",
      swap("- B2: an operator sees", "- An operator sees"),
      "B 100 Tests: line 2 does not start with its Behaviours id, as in `B3: ...`",
    ],
    [
      "a Tests line for another task's row",
      swap("- B2: an operator sees", "- B3: an operator sees"),
      "B 100 Tests: line 2 names B3, which the parent does not give to #100",
    ],
    [
      "two Tests lines for one row",
      swap("- B2: an operator sees", "- B1: an operator sees"),
      "B 100 Tests: two lines for B1; one line per row",
    ],
    [
      "a Behaviours row with no Tests line",
      swap("- B2: an operator sees the path of a config that does not parse.\n", ""),
      "B 100 Behaviours: #100 has no Tests line for B2; add it",
    ],
  ])("reports %s", (_name, change, line) => {
    expect(lintTask(change(TASK), FEATURE).lines).toContain(line);
  });
});

describe("spec-lint.mjs on a feature with design tables", () => {
  it("takes `none` under Existing code's Commit and Searches lines, and `none` or a dash in backticks in a cell", () => {
    const sentinels = [
      swap(
        "| Id | Code (path:line) | Today | With this feature | Handled by |\n| -- | --- | --- | --- | --- |\n| X1 | `src/core/config/config.ts:1-2` | reads the file | also reads profiles | S1 |",
        "none",
      ),
      swap("| `registry +1` | #100 | #102 |", "| `none` | `#100` | #102 |"),
      swap("| #102 | — |", "| #102 | `—` |"),
    ].reduce((body, change) => change(body), FEATURE);

    expect(lintFeature(sentinels, WORLD)).toEqual({
      status: 0,
      lines: ["N 200 Depends on: chain 2 of 2 tasks", "spec-lint: 0 blocking, 1 notes"],
    });
  });

  it("passes when ids, steps and hand-offs agree with its tasks, and before any task is posted", () => {
    expect(lintFeature(FEATURE, WORLD)).toEqual({
      status: 0,
      lines: ["N 200 Depends on: chain 2 of 2 tasks", "spec-lint: 0 blocking, 1 notes"],
    });
    expect(lintFeature(feature(["T1", "T2"]), { 200: { labels: ["feature:spec"] } })).toEqual({
      status: 0,
      lines: ["spec-lint: 0 blocking, 0 notes"],
    });
  });

  it.each([
    [
      "a design section left out",
      swap("## Interfaces\n", "## Ports\n"),
      WORLD,
      "B 200 body: `## Interfaces` is missing; add it",
    ],
    [
      "a design table with no Id column",
      (body: string) =>
        body.replace(fromRows(body), fromRows(body).replace("| Id | What |", "| What |")),
      WORLD,
      "B 200 Interfaces: no table with an `Id` column; add the rows, or write `none`",
    ],
    [
      "a design section with no table whose prose only starts a line with none",
      (body: string) =>
        body.replace(
          /## Interfaces\n[\s\S]*?\n## Existing code/,
          "## Interfaces\n\nThe socket adds `profile.get` for callers, and\nnone of the old calls change.\n\n## Existing code",
        ),
      WORLD,
      "B 200 Interfaces: no table with an `Id` column; add the rows, or write `none`",
    ],
    [
      "Existing code that says none without its searches",
      (body: string) =>
        body.replace(
          /Searches: `loadConfig` → 2 hits: 1 rows, 1 unaffected\.\n\n\| Id \| Code[\s\S]*?\| S1 \|\n/,
          "none\n",
        ),
      WORLD,
      "B 200 Existing code: no `Searches:` line; name the searches that found the list",
    ],
    [
      "an id of another table's letter",
      swap("| S1 | Table", "| B4 | Table"),
      WORLD,
      'B 200 Stored state: "B4" is no id; number the rows S1, S2',
    ],
    [
      "an id used twice",
      swap("| B2 | An operator sees", "| B1 | An operator sees"),
      WORLD,
      "B 200 Behaviours: B1 is used twice; renumber one",
    ],
    [
      "no Commit line under Existing code",
      swap(`Commit ${SHA.slice(0, 9)}.\n\nSearches`, "Searches"),
      WORLD,
      "B 200 Existing code: no `Commit <sha>.` line, so no path:line can be checked; add the commit read",
    ],
    [
      "a path:line past the end of its file",
      swap("read in `src/core/config/config.ts:1`", "read in `src/core/config/config.ts:99999`"),
      WORLD,
      expect.stringMatching(
        /^B 200 Stored state: `src\/core\/config\/config\.ts:99999` is past the end/,
      ),
    ],
    [
      "Existing code with no searches",
      swap("Searches: `loadConfig` → 2 hits: 1 rows, 1 unaffected.\n\n| Id | Code", "| Id | Code"),
      WORLD,
      "B 200 Existing code: no `Searches:` line; name the searches that found the list",
    ],
    [
      "a protocol version under Interfaces",
      swap("bumps the protocol by one", "protocol 78"),
      WORLD,
      "B 200 Interfaces: names a protocol version; say `bumps the protocol by one`",
    ],
    [
      "a Schema step that is a version",
      swap("`registry +1`", "V2"),
      WORLD,
      'B 200 Stored state: S1\'s Schema step "V2" is not `<owner> +<n>` or `none`',
    ],
    [
      "one schema step taken by two tasks",
      swap(
        "| `registry +1` | #100 | #102 |\n",
        "| `registry +1` | #100 | #102 |\n| S2 | Column `devices.profile` | at provision | list | nothing | — | — | `registry +1` | #102 | — |\n",
      ),
      WORLD,
      "B 200 Stored state: S1 and S2 both take `registry +1` in different tasks; give the later task the next step",
    ],
    [
      "a Stored state row of two tasks",
      swap("| `registry +1` | #100 | #102 |", "| `registry +1` | #100, #102 | — |"),
      WORLD,
      'B 200 Stored state: S1\'s Task cell "#100, #102" is not one task; name the task that adds it',
    ],
    [
      "a Task cell still `T1` once the tasks are posted",
      (body: string) => body.replace(fromRows(body), fromRows(body).replaceAll("#102", "T2")),
      WORLD,
      'B 200 Interfaces: I1\'s Task cell "T2" names no sub-issue; name the task',
    ],
    [
      "a Used by cell that names a module, not a task",
      swap("| `registry +1` | #100 | #102 |", "| `registry +1` | #100 | the CLI |"),
      WORLD,
      'B 200 Stored state: S1\'s Used by "the CLI" names no task; name the tasks, or write `—`',
    ],
    [
      "a task that uses a row without depending on the task that provides it",
      (body: string) => body,
      { ...WORLD, 102: { body: SOCKET_TASK.replace("- #100\n", "") } },
      "B 102 Depends on: #102 uses S1, which #100 provides, but does not depend on it; add #100",
    ],
  ])("reports %s", (_name, change, world, line) => {
    expect(lintFeature(change(FEATURE), world).lines).toContainEqual(line);
  });
});
