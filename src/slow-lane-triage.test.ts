import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { parseLog } from "../.agents/scripts/slow-lane-log.mjs";
import { BASH } from "./test-support/fake-command.js";
import {
  COLLECT_FAILS,
  colorEnv,
  HOOK_FAILS,
  laneVitestRun,
  PROGRESS_REPORTER,
  VITEST,
} from "./test-support/vitest-run.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "slow-lane-triage.mjs",
);

const REPORTER = PROGRESS_REPORTER;

// why: runs a printed rerun through sh as an agent would, with the lane script standing in for vitest in the lane's project.
function viaLaneScript(dir: string, command: string): string {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  const script = join(dir, "scripts", "slow-e2e.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nexec "${process.execPath}" "${VITEST}" run --project e2e --no-file-parallelism --reporter=default --reporter="${PROGRESS_REPORTER}" "$@"\n`,
  );
  chmodSync(script, 0o755);
  const ran = spawnSync(BASH, ["-c", command], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: colorEnv(false),
  });
  // why: a log from an earlier run, or a vitest line, may spell the file with backslashes on Windows; compare it slashed.
  return `${ran.stdout}${ran.stderr}`.replaceAll("\\", "/");
}

const FILE = "e2e/slow-ios-foldable.test.ts";
const TITLE = "iOS foldable simulator stream > a viewer of a leased Duo sees the cover folded";

// why: the lines the progress reporter and the lane script write, as a real lane log holds them.
function laneLog(error: string, { load = "3.0", state = "failed" } = {}): string {
  return [
    `2026-11-27T18:40:00.000Z SLOW ARGS ["${FILE}"]`,
    `2026-11-27T18:44:00.000Z SLOW START ${FILE} > ${TITLE}`,
    `2026-11-27T18:45:00.000Z SLOW LOAD ${load} on 12 cores`,
    `2026-11-27T18:46:30.000Z SLOW END ${state} 150s ${FILE} > ${TITLE}`,
    `2026-11-27T18:46:30.000Z SLOW ERROR ${error}`,
    "",
  ].join("\n");
}

interface Case {
  readonly log: string;
  readonly changed?: readonly string[];
  readonly flaky?: readonly { number: number; title: string; body: string }[];
  readonly known?: readonly { file: string; name: string; commit: string; issue: number }[];
  readonly baseLog?: string;
  readonly exit?: string;
  readonly extra?: readonly string[];
}

function triage(c: Case) {
  const dir = mkdtempSync(join(tmpdir(), "slow-triage-"));
  const path = (name: string, text: string) => {
    const file = join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  if (c.exit !== undefined) writeFileSync(join(dir, "run.log.exit"), `${c.exit}\n`);
  const args = [
    SCRIPT,
    path("run.log", c.log),
    "--base",
    "abc123",
    "--changed",
    path("changed.txt", (c.changed ?? ["src/core/lease.ts"]).join("\n")),
    "--flaky",
    path("flaky.json", JSON.stringify(c.flaky ?? [])),
    "--known",
    path("known.json", JSON.stringify({ tests: c.known ?? [] })),
    ...(c.baseLog === undefined ? [] : ["--base-log", path("base.log", c.baseLog)]),
    ...(c.extra ?? []),
  ];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
  return {
    status: result.status,
    lines: result.stdout.replaceAll("\r\n", "\n").trim().split("\n"),
    stderr: result.stderr,
  };
}

describe("slow-lane-triage.mjs", () => {
  it("prints none when the run failed nothing", () => {
    expect(triage({ log: laneLog("", { state: "passed" }) }).lines).toEqual(["none"]);
  });

  it("classes a test an open flaky-test issue names by its file and a quoted title as flaky, before anything else", () => {
    const result = triage({
      log: laneLog("expected { height: 720 } to match object { height: 506 }", { load: "150" }),
      changed: [FILE],
      flaky: [
        {
          number: 1941,
          title: "flaky: slow-ios-foldable.test.ts Duo viewer test fails at a different line",
          body: 'test "a viewer of a leased Duo sees the cover folded…" fails some runs',
        },
      ],
    });

    expect(result.lines).toEqual([`flaky ${FILE} > ${TITLE}: #1941 names it`]);
  });

  it("does not class a test flaky when the issue on its file quotes another test's title", () => {
    const result = triage({
      log: laneLog("boom"),
      flaky: [
        {
          number: 7,
          title: "flaky: slow-ios-foldable.test.ts",
          body: 'test "taps land at their fraction" fails',
        },
      ],
      baseLog: laneLog("boom", { state: "passed" }),
    });

    expect(result.lines).toEqual([`reach ${FILE} > ${TITLE}: passes at the merge base`]);
  });

  it("classes a test the nightly run on main failed as base, naming the commit and its issue", () => {
    const result = triage({
      log: laneLog("boom"),
      changed: [FILE],
      known: [{ file: FILE, name: TITLE, commit: "0123456789abcdef", issue: 1950 }],
    });

    expect(result.lines).toEqual([
      `base ${FILE} > ${TITLE}: the nightly run on main failed it at 012345678 (#1950)`,
    ]);
  });

  it("classes a test that failed over 2 load per core as load, whatever its error, and --no-load turns that off", () => {
    const log = laneLog("agent-device fold open failed: The simulator reported no panel table", {
      load: "131.9",
    });

    expect(triage({ log, changed: [FILE] }).lines).toEqual([
      `load ${FILE} > ${TITLE}: load 131.9 on 12 cores, over 2 per core`,
      `  rerun alone at the head: scripts/slow-e2e.sh ${FILE} -t '^iOS foldable simulator stream > a viewer of a leased Duo sees the cover folded$' --bail=1`,
    ]);
    expect(triage({ log, changed: [FILE], extra: ["--no-load"] }).lines).toEqual([
      `reach ${FILE} > ${TITLE}: the PR changed ${FILE}`,
    ]);
  });

  it("classes a missed withinBudget bound or a wait over 1 load per core as load, and an assertion there not", () => {
    const budget = laneLog(
      "SLOW BUDGET the stream's switch: 16163 ms of 10000 ms (5000 ms x 2.00, load 18.0 on 12 cores): expected 16163 to be less than or equal to 10000",
      { load: "18" },
    );
    const assertion = laneLog("expected 143 to be +0", { load: "18" });

    expect(triage({ log: budget }).lines[0]).toBe(
      `load ${FILE} > ${TITLE}: load 18 on 12 cores, and it failed a bound or a wait`,
    );
    expect(triage({ log: assertion, changed: [FILE] }).lines[0]).toBe(
      `reach ${FILE} > ${TITLE}: the PR changed ${FILE}`,
    );
  });

  it("takes the load from --load and --cores when the log has no load line", () => {
    const log = laneLog("waitFor timed out after 30000ms").replace(/^.*SLOW LOAD.*\n/m, "");

    expect(triage({ log, extra: ["--load", "125.3", "--cores", "12"] }).lines[0]).toBe(
      `load ${FILE} > ${TITLE}: load 125.3 on 12 cores, over 2 per core`,
    );
  });

  it("sorts a test the PR did not change by its run at the merge base: failed there is base, passed there is reach", () => {
    expect(triage({ log: laneLog("boom"), baseLog: laneLog("boom at base") }).lines).toEqual([
      `base ${FILE} > ${TITLE}: fails at the merge base too: boom at base`,
    ]);
    expect(
      triage({ log: laneLog("boom"), baseLog: laneLog("", { state: "passed" }) }).lines,
    ).toEqual([`reach ${FILE} > ${TITLE}: passes at the merge base`]);
  });

  it("leaves a test the PR did not change and no rerun sorted as unsorted, with the rerun that sorts it", () => {
    expect(triage({ log: laneLog("boom") }).lines).toEqual([
      `unsorted ${FILE} > ${TITLE}: the PR did not change its file; run it at the merge base`,
      `  rerun at abc123: scripts/slow-e2e.sh ${FILE} -t '^iOS foldable simulator stream > a viewer of a leased Duo sees the cover folded$' --bail=1`,
    ]);
  });

  it("matches a flaky-test issue that shortens the title with an ellipsis in its middle and names the file by its stem", () => {
    const log = [
      "2026-11-27T18:46:30.000Z SLOW END failed 150s e2e/slow-android-stream.test.ts > Android screen stream (real emulator) > streams a leased emulator's screen as meta, an avcC description and an H.264 key frame, leaves no server, keeps a still screen open 15 s past the silence bound with a key frame at least every 5.5 s, and ends when its lease is released",
      "2026-11-27T18:46:30.000Z SLOW ERROR fewer than 4 key frames",
      "",
    ].join("\n");
    const flaky = [
      {
        number: 1762,
        title:
          "flaky: slow-android-stream still-screen key frames stay fewer than 4 after the first 15 s",
        body: 'e2e/slow-android-stream.test.ts, "streams a leased emulator\'s screen as meta, an avcC description and an H.264 key frame, … keeps a still screen open 15 s past the silence bound with a key frame at least every 5.5 s, …" fails',
      },
    ];

    expect(triage({ log, flaky }).lines[0]).toMatch(/^flaky .*: #1762 names it$/);
  });

  // why: the log is what vitest really prints for a throwing beforeAll and a file that fails to load.
  it("a suite whose beforeAll failed and a file that failed to load are failures, not none, each with a rerun that selects it", () => {
    const run = laneVitestRun({ ...HOOK_FAILS, ...COLLECT_FAILS });

    const lines = triage({ log: run.log, exit: run.exit }).lines;

    expect(lines).toEqual([
      "unsorted e2e/slow-a.test.ts > lease (iOS) (a hook of the suite): the PR did not change its file; run it at the merge base",
      "  rerun at abc123: scripts/slow-e2e.sh e2e/slow-a.test.ts -t '^lease \\(iOS\\) > ' --bail=1",
      "unsorted e2e/slow-b.test.ts (loading the file, or a hook outside its suites): the PR did not change its file; run it at the merge base",
      "  rerun at abc123: scripts/slow-e2e.sh e2e/slow-b.test.ts --bail=1",
    ]);
    const rerun = viaLaneScript(run.dir, lines[1]?.replace(/^ {2}rerun at abc123: /, "") ?? "");
    expect(rerun.match(/SLOW END \w+ \d+s .*/g)).toEqual([
      "SLOW END skipped 0s e2e/slow-a.test.ts > lease (iOS) > one",
      "SLOW END skipped 0s e2e/slow-a.test.ts > plain > ok",
    ]);
    // why: read through the log reader, since vitest colors its output on Windows whatever the environment says.
    const again = parseLog(rerun) as { tests: { scope?: string }[] };
    expect(again.tests.filter((t) => t.scope !== undefined)).toEqual([
      {
        file: "e2e/slow-a.test.ts",
        name: "lease (iOS)",
        error: "Error: daemon did not start",
        state: "failed",
        scope: "suite",
      },
    ]);
  });

  it("reads the same failures from vitest's colored output, as a caller that forces color gets it", () => {
    const run = laneVitestRun({ ...HOOK_FAILS, ...COLLECT_FAILS }, { color: true });

    expect(run.log).toContain("\u001b[");
    expect(
      triage({ log: run.log, exit: run.exit }).lines.filter((l) => !l.startsWith(" ")),
    ).toEqual([
      "unsorted e2e/slow-a.test.ts > lease (iOS) (a hook of the suite): the PR did not change its file; run it at the merge base",
      "unsorted e2e/slow-b.test.ts (loading the file, or a hook outside its suites): the PR did not change its file; run it at the merge base",
    ]);
  });

  it("a run that exited non-zero with no failure in its log is one failure of the run, rerun with the run's arguments", () => {
    const log = laneLog("", { state: "passed" }) + "Error: Cannot find module dist/cli/main.js\n";

    expect(triage({ log, exit: "1" }).lines).toEqual([
      "unsorted the run: the PR did not change its file; run it at the merge base",
      `  rerun at abc123: scripts/slow-e2e.sh ${FILE} --bail=1`,
    ]);
  });

  // why: proves on vitest itself that the printed rerun's -t, through the shell, picks the failed test and not one whose title starts with it.
  it("the printed rerun, run through sh, selects exactly the failed test of a real vitest file", () => {
    const dir = mkdtempSync(join(tmpdir(), "slow-rerun-"));
    const name = "agent-device (iOS) > x > it's $1 [a] (b)";
    mkdirSync(join(dir, "e2e"));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "vitest.config.js"), "export default {};");
    writeFileSync(
      join(dir, "e2e", "slow-x.test.ts"),
      [
        'import { describe, it } from "vitest";',
        'describe("agent-device (iOS) > x", () => {',
        '  it("it\'s $1 [a] (b)", () => {});',
        '  it("it\'s $1 [a] (b) and more", () => {});',
        "});",
        'describe("other", () => { it("it\'s $1 [a] (b)", () => {}); });',
        "",
      ].join("\n"),
    );
    const script = join(dir, "scripts", "slow-e2e.sh");
    writeFileSync(
      script,
      `#!/bin/sh\nexec "${process.execPath}" "${VITEST}" run --root "${dir}" --reporter="${REPORTER}" "$@"\n`,
    );
    chmodSync(script, 0o755);
    const log = `2026-11-27T18:46:30.000Z SLOW END failed 1s e2e/slow-x.test.ts > ${name}\n`;
    const rerun = triage({ log }).lines[1]?.replace(/^ {2}rerun at abc123: /, "") ?? "";

    const ran = spawnSync(BASH, ["-c", rerun], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: colorEnv(false),
    });

    expect(ran.stdout.replaceAll("\\", "/").match(/SLOW END \w+ \d+s .*/g)).toEqual([
      `SLOW END passed 0s e2e/slow-x.test.ts > ${name}`,
      "SLOW END skipped 0s e2e/slow-x.test.ts > agent-device (iOS) > x > it's $1 [a] (b) and more",
      "SLOW END skipped 0s e2e/slow-x.test.ts > other > it's $1 [a] (b)",
    ]);
  });

  it("reads a Windows log's backslashed file path as the slashed path a PR's diff names", () => {
    const log = [
      "2026-11-27T18:46:30.000Z SLOW END failed 1s e2e\\slow-ios-foldable.test.ts > iOS foldable simulator stream > a viewer of a leased Duo sees the cover folded",
      "2026-11-27T18:46:30.000Z SLOW ERROR boom",
      "",
    ].join("\n");

    expect(triage({ log, changed: [FILE] }).lines).toEqual([
      `reach ${FILE} > ${TITLE}: the PR changed ${FILE}`,
    ]);
  });

  it("exits 64 with its usage on an unknown flag", () => {
    const result = triage({ log: laneLog("boom"), extra: ["--nope"] });

    expect([result.status, result.stderr]).toEqual([
      64,
      expect.stringContaining("usage: scripts/slow-e2e.sh triage <log>"),
    ]);
  });
});
