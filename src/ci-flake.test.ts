import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { flakeReport, issueFor, reportText, testsIn } from "../.agents/scripts/ci-flake.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "ci-flake.mjs");

const SLOW = "src/a/slow.test.ts > waits > for the lock";
const LEASE = "e2e/lease.test.ts > lease > ends";
const ONCE = "src/b/once.test.ts > once";

let nextJob = 100;
const job = (name: string, conclusion = "success") => ({ id: nextJob++, name, conclusion });

function run(id: number, conclusion: string, jobs: unknown[], extra: object = {}) {
  return {
    id,
    sha: `${id}abcdef0`,
    event: "push",
    branch: "main",
    conclusion,
    attempt: 1,
    createdAt: "2026-11-25T10:00:00Z",
    jobs,
    earlier: [],
    ...extra,
  };
}

function world(flaky: { number: number; title: string; body: string; closedAt?: string }[] = []) {
  nextJob = 100;
  const unit1 = job("Unit tests", "failure");
  const e2e1 = job("E2E (2/3)", "failure");
  const unit2 = job("Unit tests", "failure");
  const earlier = job("E2E (1/3)", "failure");
  const once = job("Unit tests (Windows) (3/3)", "failure");
  return {
    from: "2026-11-01T00:00:00.000Z",
    to: "2026-11-29T00:00:00.000Z",
    runs: [
      run(1, "failure", [unit1, job("E2E (1/3)"), e2e1, job("Quality", "failure")]),
      run(2, "failure", [unit2, job("E2E (1/3)"), job("E2E (2/3)"), job("Quality", "failure")]),
      run(3, "success", [job("Unit tests"), job("E2E (1/3)"), job("E2E (2/3)"), job("Quality")]),
      run(4, "cancelled", []),
      run(5, "success", [job("E2E (1/3)")], {
        event: "pull_request",
        branch: "task/9",
        attempt: 2,
        earlier: [earlier, job("Quality", "failure")],
      }),
      run(6, "failure", [once], { event: "pull_request", branch: "task/9" }),
      run(7, "failure", [once, job("Unit tests"), job("E2E (1/3)"), job("E2E (2/3)")]),
    ],
    tests: {
      [unit1.id]: [SLOW],
      [e2e1.id]: [LEASE],
      [unit2.id]: [SLOW],
      [earlier.id]: [LEASE],
      [once.id]: [ONCE],
    },
    flaky,
  };
}

describe("ci-flake.mjs", () => {
  it("prints the failure rate of main pushes per job, the reruns that passed, the tests by runs failed, and the issues it would file", () => {
    const report = flakeReport(world());

    expect(reportText(report, null).split("\n")).toEqual([
      "CI on main pushes, 2026-11-01 to 2026-11-29: 3 of 4 finished runs failed (75.0%)",
      "  Unit tests (Windows) 1/1 100.0%",
      "  Unit tests 2/4 50.0%",
      "  E2E 1/4 25.0%",
      "Reruns that passed: 1 runs (E2E 1)",
      "Top failing tests:",
      `  2 ${LEASE}`,
      `  2 ${SLOW}`,
      `  1 ${ONCE}`,
      "Would file: 2 (0 flaky-test issues open, at most 8)",
      "  flaky: lease.test.ts failed in 2 CI runs (E2E)",
      "  flaky: slow.test.ts failed in 2 CI runs (Unit tests)",
    ]);
  });

  it("files nothing for a test file an open flaky-test issue names", () => {
    const report = flakeReport(
      world([{ number: 40, title: "flaky: slow.test.ts times out", body: "" }]),
    );

    expect(report.toFile.map((c: { file: string }) => c.file)).toEqual(["e2e/lease.test.ts"]);
  });

  it("counts only the runs after a closed flaky-test issue that names the file was closed", () => {
    const fixed = (closedAt: string) =>
      flakeReport(world([{ number: 41, title: "flaky: lease.test.ts", body: "", closedAt }]));
    const files = (report: { toFile: { file: string; runs: unknown[] }[] }) =>
      report.toFile.map((c) => `${c.file} ${c.runs.length}`);

    expect(files(fixed("2026-11-25T09:00:00Z"))).toEqual([
      "e2e/lease.test.ts 2",
      "src/a/slow.test.ts 2",
    ]);
    expect(files(fixed("2026-11-25T11:00:00Z"))).toEqual(["src/a/slow.test.ts 2"]);
    expect(fixed("2026-11-25T11:00:00Z").open).toBe(0);
  });

  it("files nothing for a file that last failed more than 7 days before the window's end, and puts the most recent failures first", () => {
    const base = world();
    const recent = (...ids: number[]) =>
      base.runs.map((r) => ({
        ...r,
        createdAt: ids.includes(r.id) ? "2026-11-22T01:00:00Z" : "2026-11-21T23:00:00Z",
      }));
    const files = (runs: unknown[]) =>
      flakeReport({ ...base, runs }).toFile.map((c: { file: string }) => c.file);

    expect(files(recent())).toEqual([]);
    expect(files(recent(2))).toEqual(["src/a/slow.test.ts"]);
    expect(files(recent(1, 2))).toEqual(["src/a/slow.test.ts", "e2e/lease.test.ts"]);
  });

  it("names a Playwright test's file without its line and column", () => {
    const spec = "e2e/console/fleet.spec.ts:12:3 › fleet › lists workers";
    const base = world();
    const tests = Object.fromEntries(Object.keys(base.tests).map((id) => [id, [spec]]));

    const report = flakeReport({ ...base, tests });

    expect(report.toFile.map((c: { file: string }) => c.file)).toEqual([
      "e2e/console/fleet.spec.ts",
    ]);
  });

  it("files only what fits under 8 open flaky-test issues, and names the rest", () => {
    const open = Array.from({ length: 7 }, (_, n) => ({
      number: n,
      title: `flaky: t${n}`,
      body: "",
    }));

    const text = reportText(flakeReport(world(open)), null);

    expect(text.split("\n").slice(-3)).toEqual([
      "Would file: 1 (7 flaky-test issues open, at most 8)",
      "  flaky: lease.test.ts failed in 2 CI runs (E2E)",
      "Over the cap, not filed: src/a/slow.test.ts (2); close a flaky-test issue first",
    ]);
  });

  it("writes an issue that names the file, each test title and each run", () => {
    const report = flakeReport(world());

    const { title, body } = issueFor(report.toFile[0], report);

    expect(title).toBe("flaky: lease.test.ts failed in 2 CI runs (E2E)");
    expect(body).toContain(
      "`e2e/lease.test.ts` failed in 2 CI runs between 2026-11-01 and 2026-11-29",
    );
    expect(body).toContain("- lease > ends");
    expect(body).toContain("- CI run 1 at 1abcdef, job `E2E (2/3)`");
    expect(body).toContain("- CI run 5 at 5abcdef, job `E2E (1/3)`");
    expect(body.trimEnd().endsWith("*Written by an agent.*")).toBe(true);
  });

  it("reads failed tests from a vitest log and a Playwright log, colour codes and all", () => {
    const esc = String.fromCharCode(27);
    const log = [
      `2026-11-28T11:30:59Z ${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m ${esc}[30m${esc}[42m unit ${esc}[49m${esc}[39m src/a/slow.test.ts${esc}[2m > ${esc}[22mwaits${esc}[2m > ${esc}[22mfor the lock`,
      "2026-11-28T11:31:00Z   1) [chromium] › e2e/console/fleet.spec.ts:12:3 › fleet › lists workers",
      "2026-11-28T11:31:01Z  ✓ src/b/once.test.ts > once",
      `2026-11-28T11:31:02Z ^[[41m FAIL ^[[49m src/a/slow.test.ts > waits > for the lock`,
    ].join("\n");

    expect(testsIn(log)).toEqual([SLOW, "e2e/console/fleet.spec.ts:12:3 › fleet › lists workers"]);
  });

  it("opens no issue without --file, and refuses a window that is not a number of days", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ci-flake-")), "world.json");
    writeFileSync(file, JSON.stringify(world()));
    const script = (...args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

    const dry = script("--input", file);
    const bad = script("--days", "soon", "--input", file);

    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("Would file: 2 (0 flaky-test issues open, at most 8)");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("usage: ci-flake.mjs");
  });
});
