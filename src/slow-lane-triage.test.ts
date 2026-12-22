import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "slow-lane-triage.mjs",
);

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

  it("a run that exited non-zero with no failure in its log is one failure of the run, rerun with the run's arguments", () => {
    const log = laneLog("", { state: "passed" }) + "Error: Cannot find module dist/cli/main.js\n";

    expect(triage({ log, exit: "1" }).lines).toEqual([
      "unsorted the run: the PR did not change its file; run it at the merge base",
      `  rerun at abc123: scripts/slow-e2e.sh ${FILE} --bail=1`,
    ]);
  });
});
