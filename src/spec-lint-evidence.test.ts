import { describe, expect, it } from "vitest";

import { FEATURE, WORLD, lintFeature, swap } from "./test-spec-lint.js";

const OLD_STORED =
  "| Id | What and where | Created, changed, deleted by | Listed or swept by | A restart mid-step leaves | Schema step | Task | Used by |\n| -- | --- | --- | --- | --- | --- | --- | --- |\n| S1 | Table `profiles`, read in `src/core/config/config.ts:1` | created at start | doctor | nothing | `registry +1` | #100 | #102 |\n";

const SEARCHES = "Searches: `loadConfig` → 2 hits: 1 rows, 1 unaffected.";

const withoutEvidence = [
  swap("| Seam (reached: n/n) |", "| Seam |"),
  (body: string) =>
    body.replace(
      /## Stored state\n\n[\s\S]*?\n\n## Interfaces/,
      () => `## Stored state\n\n${OLD_STORED}\n## Interfaces`,
    ),
  swap("`loadConfig`; reached: 3/3", "`loadConfig`"),
  swap(" (today: accepted)", ""),
  swap("- The worker keeps the profile (B1, S1).", "- The worker keeps the profile."),
  swap(SEARCHES, "Searches: `loadConfig` (2 hits)."),
].reduce((body, change) => change(body), FEATURE);

describe("spec-lint.mjs on the evidence a feature body shows", () => {
  it.each([
    [
      "a Behaviours row whose Seam holds no reached count",
      swap("`loadConfig`; reached: 3/3", "`loadConfig`"),
      "B 200 Behaviours: B1's Seam holds no `reached: <n>/<n>`; run a throwaway test that brings the system to each case's starting state, and write how many it reached",
    ],
    [
      "a Behaviours row that reached fewer starting states than it has cases",
      swap("reached: 3/3", "reached: 2/3"),
      "B 200 Behaviours: B1's Seam says `reached: 2/3`; reach the other cases, give the row another seam, or make the helper a row",
    ],
    [
      "a Behaviours row whose Cases give no result of today's code",
      swap(" (today: accepted)", ""),
      "B 200 Behaviours: B1's Cases hold no `today: <result>`; write what today's code answers for each case",
    ],
    [
      "a Completion condition that names no design row",
      swap("- The worker keeps the profile (B1, S1).", "- The worker keeps the profile."),
      'B 200 Completion conditions: "The worker keeps the profile." names no design row; add the id of each row that delivers it, as in `(B3, S1)`',
    ],
    [
      "a Completion condition that names an id no table has",
      swap("(B1, S1)", "(B1, S7)"),
      'B 200 Completion conditions: "The worker keeps the profile (B1, S7)." names S7, which is no row of the design; fix the id',
    ],
    [
      "a search that does not account for its hits",
      swap(SEARCHES, "Searches: `loadConfig` (2 hits)."),
      'B 200 Existing code: the search "`loadConfig` (2 hits)" is not written `<pattern> → <n> hits: <k> rows, <m> unaffected`; account for every hit',
    ],
    [
      "a second search, in a bullet, whose rows and unaffected hits do not add up",
      swap(SEARCHES, `${SEARCHES}\n\n- \`profiles\` → 5 hits: 1 rows, 3 unaffected`),
      'B 200 Existing code: the search "`profiles`" has 5 hits but 1 rows and 3 unaffected; account for every hit',
    ],
    [
      "a Stored state table without one of the two upgrade columns",
      swap("| Absent or pruned | Schema step |", "| Pruned | Schema step |"),
      "B 200 Stored state: no `Absent or pruned` column; add it from the feature template",
    ],
    [
      "an empty cell in an upgrade column",
      swap("| no table: created empty | — |", "|  | — |"),
      'B 200 Stored state: S1\'s "Written by the old version, or under the old default" cell is empty; say what the feature does with it, or write `—`',
    ],
    [
      "a row that names another tool and cites no run",
      swap(
        "| A caller reads the profile over the socket |",
        "| A caller reads what `adb devices` printed |",
      ),
      "N 200 Behaviours: B3 names `adb` and cites no run; when the row prints or parses its output, add `ran: <command> → <the line it printed>`",
    ],
  ])("reports %s", (_name, change, expected) => {
    expect(lintFeature(FEATURE, WORLD).status).toBe(0);

    const result = lintFeature(change(FEATURE), WORLD);

    expect(result.lines).toContain(expected);
    expect(result.status).toBe(expected.startsWith("B") ? 1 : 0);
  });

  it("takes a search with no hits, two searches on one line, and a tool row that cites its run", () => {
    const body = [
      swap(
        SEARCHES,
        "Searches: `loadConfig` -> 2 hits: 2 rows, 0 unaffected; `a; b` → 0 hits.\n\n- `profiles` → 1 hit: 0 rows, 1 unaffected",
      ),
      swap(
        "| A caller reads the profile over the socket |",
        "| A caller reads what `adb devices` printed, ran: `adb devices` → `List of devices attached` |",
      ),
    ].reduce((text, change) => change(text), FEATURE);

    expect(lintFeature(body, WORLD)).toEqual(lintFeature(FEATURE, WORLD));
  });

  it("gives a body written from the template before these checks one note and none of their lines", () => {
    const result = lintFeature(withoutEvidence, WORLD);

    expect(result).toEqual({
      status: 0,
      lines: [
        "N 200 body: written from the feature template before its evidence checks (reached counts, row ids under Completion conditions, searches that account for their hits, the two upgrade columns of Stored state); none of them ran",
        "N 200 Depends on: chain 2 of 2 tasks",
        "spec-lint: 0 blocking, 2 notes",
      ],
    });
  });

  it.each([
    ["the Behaviours header", swap("| Seam (reached: n/n) |", "| Seam |")],
    [
      "the Stored state columns",
      swap(
        "| Written by the old version, or under the old default | Absent or pruned |",
        "| Old | Gone |",
      ),
    ],
  ])("still runs the checks on a body that lost only %s", (_name, change) => {
    const result = lintFeature(swap("reached: 3/3", "reached: 2/3")(change(FEATURE)), WORLD);

    expect(result.lines).toContainEqual(expect.stringContaining("B1's Seam says `reached: 2/3`"));
  });
});
