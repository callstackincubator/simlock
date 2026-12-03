import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { flakeReport, issueFor, reportText, testsIn } from "../.agents/scripts/ci-flake.mjs";
import { fakeGh } from "./test-support/fake-gh.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "ci-flake.mjs");

const SLOW = "src/a/slow.test.ts > waits > for the lock";
const LEASE = "e2e/lease.test.ts > lease > ends";
const RENEW = "e2e/lease.test.ts > lease > renews";
const ONCE = "src/b/once.test.ts > once";
const SPEC = "e2e/console/fleet.spec.ts:12:3 › fleet › lists workers";

let nextJob = 100;
const job = (name: string, conclusion = "success") => ({ id: nextJob++, name, conclusion });

function run(
  id: number,
  conclusion: string,
  createdAt: string,
  jobs: unknown[],
  extra: object = {},
) {
  return {
    id,
    sha: `${id}abcdef0`,
    event: "push",
    branch: "main",
    conclusion,
    attempt: 1,
    createdAt,
    jobs,
    earlier: [],
    ...extra,
  };
}

type Flaky = { number: number; title: string; body: string; closedAt?: string | null };

// why: lease.test.ts fails on main on 11-24 and on a PR's rerun on 11-26, slow.test.ts on main on
// 11-24 and 11-25, so a date between them tells a fixed flake from a live one. The Console job's
// log was never read and the rerun's Unit tests log named no test.
function world(flaky: Flaky[] = []) {
  nextJob = 100;
  const unit1 = job("Unit tests", "failure");
  const e2e1 = job("E2E (2/3)", "failure");
  const unit2 = job("Unit tests", "failure");
  const install = job("Console (1/2)", "failure");
  const earlier = job("E2E (1/3)", "failure");
  const rerunUnit = job("Unit tests", "failure");
  const once = job("Unit tests (Windows) (3/3)", "failure");
  return {
    from: "2026-11-01T00:00:00.000Z",
    to: "2026-11-29T00:00:00.000Z",
    runs: [
      run(1, "failure", "2026-11-24T10:00:00Z", [
        unit1,
        job("E2E (1/3)"),
        e2e1,
        job("Quality", "failure"),
      ]),
      run(2, "failure", "2026-11-25T10:00:00Z", [
        unit2,
        job("E2E (1/3)"),
        job("E2E (2/3)"),
        install,
      ]),
      run(3, "success", "2026-11-25T12:00:00Z", [
        job("Unit tests"),
        job("E2E (1/3)"),
        job("E2E (2/3)"),
      ]),
      run(4, "cancelled", "2026-11-25T13:00:00Z", []),
      run(5, "success", "2026-11-26T10:00:00Z", [job("E2E (1/3)")], {
        event: "pull_request",
        branch: "task/9",
        attempt: 2,
        earlier: [earlier, rerunUnit, job("Unit tests", "failure"), job("Quality", "failure")],
      }),
      run(6, "failure", "2026-11-26T11:00:00Z", [once], {
        event: "pull_request",
        branch: "task/9",
      }),
      run(7, "failure", "2026-11-27T10:00:00Z", [
        once,
        job("Unit tests"),
        job("E2E (1/3)"),
        job("E2E (2/3)"),
      ]),
    ],
    tests: {
      [unit1.id]: [SLOW],
      [e2e1.id]: [LEASE],
      [unit2.id]: [SLOW],
      [earlier.id]: [RENEW],
      [rerunUnit.id]: [],
      [once.id]: [ONCE],
    },
    flaky,
  };
}

const files = (report: { toFile: { file: string; runs: unknown[] }[] }) =>
  report.toFile.map((c) => `${c.file} ${c.runs.length}`);

describe("ci-flake.mjs", () => {
  it("prints the failure rate of main pushes per job, the reruns that passed, the jobs whose log names no test, the tests by runs failed, and the issues it would file", () => {
    const report = flakeReport(world());

    expect(reportText(report, null).split("\n")).toEqual([
      "CI on main pushes, 2026-11-01 to 2026-11-29: 3 of 4 finished runs failed (75.0%)",
      "  Console 1/1 100.0%",
      "  Unit tests (Windows) 1/1 100.0%",
      "  Unit tests 2/4 50.0%",
      "  E2E 1/4 25.0%",
      "Reruns that passed: 1 runs (E2E 1, Unit tests 1)",
      "Failed jobs whose log names no test: 3 (Unit tests 2, Console 1)",
      "Top failing tests:",
      `  2 ${SLOW}`,
      `  1 ${LEASE}`,
      `  1 ${RENEW}`,
      `  1 ${ONCE}`,
      "Would file: 2 (0 flaky-test issues open, at most 8)",
      "  flaky: lease.test.ts failed in 2 CI runs (E2E)",
      "  flaky: slow.test.ts failed in 2 CI runs (Unit tests)",
    ]);
  });

  it("says so when the window holds no finished run on main, and no failed job", () => {
    const report = flakeReport({ ...world(), runs: [] });

    expect(reportText(report, null).split("\n").slice(0, 3)).toEqual([
      "CI on main pushes, 2026-11-01 to 2026-11-29: no finished run",
      "Reruns that passed: 0 runs",
      "Failed jobs whose log names no test: none",
    ]);
  });

  it("files nothing for a test file an open flaky-test issue names", () => {
    const report = flakeReport(
      world([{ number: 40, title: "flaky: slow.test.ts times out", body: "" }]),
    );

    expect(files(report)).toEqual(["e2e/lease.test.ts 2"]);
  });

  it("counts only the runs after a closed flaky-test issue that names the file was closed", () => {
    const fixed = (closedAt: string) =>
      flakeReport(world([{ number: 41, title: "flaky: lease.test.ts", body: "", closedAt }]));

    expect(files(fixed("2026-11-23T00:00:00Z"))).toEqual([
      "e2e/lease.test.ts 2",
      "src/a/slow.test.ts 2",
    ]);
    expect(files(fixed("2026-11-25T00:00:00Z"))).toEqual(["src/a/slow.test.ts 2"]);
    expect(fixed("2026-11-25T00:00:00Z").open).toBe(0);
  });

  it("files nothing for a file that last failed more than 7 days before the window's end, and puts the most recent failures first", () => {
    const base = world();
    const recent = (...ids: number[]) =>
      base.runs.map((r) => ({
        ...r,
        createdAt: ids.includes(r.id) ? "2026-11-22T01:00:00Z" : "2026-11-21T23:00:00Z",
      }));
    const filed = (runs: unknown[]) =>
      flakeReport({ ...base, runs }).toFile.map((c: { file: string }) => c.file);

    expect(filed(recent())).toEqual([]);
    expect(filed(recent(2))).toEqual(["src/a/slow.test.ts"]);
    expect(filed(recent(1, 2))).toEqual(["src/a/slow.test.ts", "e2e/lease.test.ts"]);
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

  it("writes an issue that names the file, each of its failing tests and each run", () => {
    const report = flakeReport(world());

    const { title, body } = issueFor(report.toFile[0], report);

    expect(title).toBe("flaky: lease.test.ts failed in 2 CI runs (E2E)");
    expect(body).toContain(
      "`e2e/lease.test.ts` failed in 2 CI runs between 2026-11-01 and 2026-11-29",
    );
    expect(body).toContain("Tests:\n\n- lease > ends\n- lease > renews\n");
    expect(body).toContain("- CI run 1 at 1abcdef, job `E2E (2/3)`");
    expect(body).toContain("- CI run 5 at 5abcdef, job `E2E (1/3)`");
    expect(body.trimEnd().endsWith("*Written by an agent.*")).toBe(true);
  });

  it("lists no title for a failure named by its file alone, as vitest names a file that failed to load", () => {
    const base = world();
    const [e2e] = Object.entries(base.tests).find(([, tests]) => tests.includes(LEASE)) ?? [];
    const report = flakeReport({
      ...base,
      tests: { ...base.tests, [String(e2e)]: [LEASE, "e2e/lease.test.ts"] },
    });

    const { body } = issueFor(report.toFile[0], report);

    expect(body).toContain("Tests:\n\n- lease > ends\n- lease > renews\n\nRuns:");
  });

  it("names a Playwright test's file without its line and column, and its title after the file", () => {
    const base = world();
    const tests = Object.fromEntries(Object.keys(base.tests).map((id) => [id, [SPEC]]));

    const report = flakeReport({ ...base, tests });

    expect(report.toFile.map((c: { file: string }) => c.file)).toEqual([
      "e2e/console/fleet.spec.ts",
    ]);
    expect(issueFor(report.toFile[0], report).body).toContain(
      "Tests:\n\n- fleet › lists workers\n",
    );
  });

  it("reads failed tests from vitest and Playwright logs, with the escape byte or GitHub's ^[ spelling inside the name", () => {
    const esc = String.fromCharCode(27);
    const log = [
      `2026-11-28T11:30:59Z ${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m ${esc}[30m${esc}[42m unit ${esc}[49m${esc}[39m src/a/slow.test.ts${esc}[2m > ${esc}[22mwaits${esc}[2m > ${esc}[22mfor the lock`,
      `2026-11-28T11:31:00Z   1) [chromium] › ${SPEC}`,
      "2026-11-28T11:31:01Z  ✓ src/b/once.test.ts > once",
      "2026-11-28T11:31:02Z ^[[41m FAIL ^[[49m src/c/caret.test.ts^[[2m > ^[[22mcase",
    ].join("\n");

    expect(testsIn(log)).toEqual([SLOW, SPEC, "src/c/caret.test.ts > case"]);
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

  it(
    "reads the window's runs a day at a time, each job list, the attempts before a rerun, the failed jobs' logs and the flaky-test issues from GitHub",
    { timeout: 60_000 },
    () => {
      const runs = "repos/o/r/actions/workflows/ci.yml/runs";
      const ghRun = (
        id: number,
        event: string,
        conclusion: string,
        attempt: number,
        created_at: string,
      ) => ({
        id,
        head_sha: `${id}0000000`,
        event,
        head_branch: event === "push" ? "main" : "task/9",
        conclusion,
        run_attempt: attempt,
        created_at,
      });
      const gh = fakeGh({
        [runs]: { workflow_runs: [] },
        [`${runs}?created=2026-11-27`]: {
          workflow_runs: [
            ghRun(1, "push", "failure", 1, "2026-11-27T13:00:00Z"),
            ghRun(9, "push", "failure", 1, "2026-11-27T11:00:00Z"),
          ],
        },
        [`${runs}?created=2026-11-28`]: {
          workflow_runs: [
            ghRun(2, "pull_request", "success", 2, "2026-11-28T09:00:00Z"),
            ghRun(3, "push", "success", 1, "2026-11-28T10:00:00Z"),
          ],
        },
        "repos/o/r/actions/runs/1/jobs": {
          jobs: [
            { id: 11, name: "E2E (1/3)", conclusion: "failure" },
            { id: 12, name: "Console (1/2)", conclusion: "failure" },
            { id: 13, name: "Quality", conclusion: "failure" },
          ],
        },
        "repos/o/r/actions/runs/3/jobs": {
          jobs: [{ id: 31, name: "E2E (1/3)", conclusion: "success" }],
        },
        "repos/o/r/actions/runs/2/jobs": {
          jobs: [{ id: 22, name: "Unit tests", conclusion: "success" }],
        },
        "repos/o/r/actions/runs/2/attempts/1/jobs": {
          jobs: [{ id: 21, name: "Unit tests", conclusion: "failure" }],
        },
        "repos/o/r/actions/jobs/11/logs": {
          $text: "2026-11-27T13:01:00Z  FAIL  e2e/lease.test.ts > lease > ends\n",
        },
        "repos/o/r/actions/jobs/12/logs": { $status: 410, $message: "Gone" },
        "repos/o/r/actions/jobs/21/logs": {
          $text: "2026-11-28T09:01:00Z  FAIL  e2e/lease.test.ts > lease > renews\n",
        },
        "repos/o/r/issues?labels=flaky-test&state=all": [
          { number: 5, title: "flaky: other.test.ts", body: "", closed_at: null },
        ],
      });

      const out = spawnSync(
        process.execPath,
        [SCRIPT, "--days", "1", "--end", "2026-11-28T12:00:00Z"],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: gh.env,
        },
      );

      expect(out.stderr).toBe("");
      expect(out.stdout.split("\n")).toEqual([
        "CI on main pushes, 2026-11-27 to 2026-11-28: 1 of 2 finished runs failed (50.0%)",
        "  Console 1/1 100.0%",
        "  E2E 1/2 50.0%",
        "Reruns that passed: 1 runs (Unit tests 1)",
        "Failed jobs whose log names no test: 1 (Console 1)",
        "Top failing tests:",
        `  1 ${LEASE}`,
        `  1 ${RENEW}`,
        "Would file: 1 (1 flaky-test issues open, at most 8)",
        "  flaky: lease.test.ts failed in 2 CI runs (E2E, Unit tests)",
        "",
      ]);
    },
  );
});
