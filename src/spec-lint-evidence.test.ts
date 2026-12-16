import { describe, expect, it } from "vitest";

import { FEATURE, WORLD, lintFeature, swap } from "./test-spec-lint.js";

const OLD_STORED =
  "| Id | What and where | Created, changed, deleted by | Listed or swept by | A restart mid-step leaves | Schema step | Task | Used by |\n| -- | --- | --- | --- | --- | --- | --- | --- |\n| S1 | Table `profiles`, read in `src/core/config/config.ts:1` | created at start | doctor | nothing | `registry +1` | #100 | #102 |\n";

const SEARCHES = "Searches: `loadConfig` → 2 hits: 1 rows, 1 unaffected.";

const SHOWN = "the `profile.get` answer (B3); doctor (not shown: lists no profiles)";

const withoutShownOn = [
  swap("| Errors and limits | Shown on |", "| Errors and limits |"),
  swap(
    "| -- | --- | --- | --- | --- | --- | --- | --- |",
    "| -- | --- | --- | --- | --- | --- | --- |",
  ),
  swap(` ${SHOWN} |`, ""),
].reduce((change, next) => (body: string) => next(change(body)));

const withoutEvidence = [
  withoutShownOn,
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
    [
      "a row that names sdkmanager and cites no run",
      swap(
        "| A caller reads the profile over the socket |",
        "| A caller reads what `sdkmanager --list` printed |",
      ),
      "N 200 Behaviours: B3 names `sdkmanager` and cites no run; when the row prints or parses its output, add `ran: <command> → <the line it printed>`",
    ],
    [
      "an Interfaces row that names colima and cites no run",
      swap("| `profile.get` |", "| `colima status` |"),
      "N 200 Interfaces: I1 names `colima` and cites no run; when the row prints or parses its output, add `ran: <command> → <the line it printed>`",
    ],
    [
      "an Interfaces row whose Shown on cell is empty",
      swap(SHOWN, ""),
      "B 200 Interfaces: I1's Shown on cell is empty; list every place that shows what the row adds, each followed by the Behaviours row that proves it there, as in `seed --json (B7)`, or `not shown: <why>`; write `—` when nothing outside the code reads it",
    ],
    [
      "an Interfaces row whose Shown on cell names no Behaviours row",
      swap(SHOWN, "the `profile.get` answer; doctor"),
      "B 200 Interfaces: I1's Shown on cell names no Behaviours row and no `not shown:`; follow each place with the row whose case proves it there, as in `seed --json (B7)`, or write `not shown: <why>`",
    ],
    [
      "an Interfaces row whose Shown on cell names a Behaviours row that does not exist",
      swap("answer (B3)", "answer (B9)"),
      "B 200 Interfaces: I1's Shown on cell names B9, which is no Behaviours row; fix the id",
    ],
    [
      "an Interfaces table with no Shown on column",
      withoutShownOn,
      "N 200 Interfaces: no `Shown on` column, so no row says where what it adds is shown; written from the feature template before that column, none of its checks ran",
    ],
    [
      "a Behaviours row that cites a log under /private/tmp",
      swap(
        "present; absent (today: unknown method)",
        "present; absent (today: unknown method; exit 1, /private/tmp/facts7.log)",
      ),
      "B 200 Behaviours: B3 cites `/private/tmp/facts7.log`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "an Interfaces row whose ran: clause names a file under /var/folders",
      swap(
        '`no profile named "<name>"`',
        '`no profile named "<name>"`, ran: `docker info` → /var/folders/x1/T/info.txt',
      ),
      "B 200 Interfaces: I1 cites `/var/folders/x1/T/info.txt`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "an Existing code row that says to see a log in a folder whose name only starts like the product's",
      swap("| also reads profiles |", "| also reads profiles, see ~/.simlock-notes/run.log |"),
      "B 200 Existing code: X1 cites `~/.simlock-notes/run.log`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "an Existing code row that says to see a log in a folder named as a backup of the product's",
      swap("| also reads profiles |", "| also reads profiles, see ~/.simlock.bak/run.log |"),
      "B 200 Existing code: X1 cites `~/.simlock.bak/run.log`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "an Existing code row that says to see a log in the home directory",
      swap("| also reads profiles |", "| also reads profiles, see ~/notes/run.log |"),
      "B 200 Existing code: X1 cites `~/notes/run.log`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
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

  it.each([
    ["a Shown on cell that holds `—`", swap(SHOWN, "—")],
    ["a Shown on cell that holds only `not shown:`", swap(SHOWN, "not shown: an internal port")],
    [
      "a row about the product's own files in the home directory",
      swap(
        "| also reads profiles |",
        "| writes ~/.simlock/config.json and reads its defaults from ~/.simlock/defaults.json |",
      ),
    ],
    [
      "a row that names the product's own log in its data directory",
      swap(
        "| also reads profiles |",
        "| also reads profiles; a failure is in the daemon log ~/.simlock/daemon.log, see ~/.simlock/config.json for the key |",
      ),
    ],
    [
      "a row that says to see the product's data directory, where a colon, an apostrophe or a full stop follows it",
      swap(
        "| also reads profiles |",
        "| also reads profiles; for the key see ~/.simlock: its config.json holds it. A failure is in the log, see ~/.simlock's daemon.log. For the rest see ~/.simlock. |",
      ),
    ],
    [
      "a row that cites a run, then says where the product writes",
      swap(
        "| A caller reads the profile over the socket |",
        "| A caller reads what `adb devices` printed, ran: `adb devices` → `List of devices attached`; the profile is kept in ~/.simlock/profiles.json |",
      ),
    ],
    [
      "a row about a socket the product makes under /tmp",
      swap(
        "| A caller reads the profile over the socket |",
        "| A caller reads the profile over /tmp/simlock.sock |",
      ),
    ],
  ])("passes %s", (_name, change) => {
    expect(lintFeature(change(FEATURE), WORLD)).toEqual(lintFeature(FEATURE, WORLD));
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
