import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

it("a new pass cannot hide a skipped or missing journey, even after an attempted baseline update", () => {
  const root = mkdtempSync(join(tmpdir(), "journeys-"));
  const briefs = join(root, "briefs");
  const reports = join(root, "reports");
  mkdirSync(briefs);
  mkdirSync(reports);
  const record = (name: string, status: string) => {
    writeFileSync(join(briefs, `${name}.md`), "");
    writeFileSync(join(reports, `${name}.md`), `# ${name}: ${status}\n`);
  };
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [".agents/scripts/journey-results.mjs", "release", briefs, reports, "abc1234", ...args],
      { encoding: "utf8", env: { ...process.env, SIMLOCK_SLOW_TOOLS: root } },
    );
  record("01-upgrade", "PASS");
  record("02-remote", "PASS");
  expect(run("--accept").status).toBe(0);
  record("01-upgrade", "BLOCKED");
  record("03-lease", "PASS");
  expect(run("--accept").status).toBe(1);
  writeFileSync(join(reports, "02-remote.md"), "");
  const report = run();
  expect(report.status).toBe(0);
  expect(report.stdout).toContain("lost: 01 blocked");
  expect(report.stdout).toContain("lost: 02 missing");
  expect(report.stdout).toContain("gained: 03");
});
