import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "audit-check.mjs");

function advisory(id: string, severity: string) {
  return {
    github_advisory_id: id,
    severity,
    module_name: "cross-spawn",
    vulnerable_versions: "<7.1.1",
    url: `https://github.com/advisories/${id}`,
  };
}

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function check(advisories: object[], allowlist: object[]) {
  dir = mkdtempSync(join(tmpdir(), "audit-check-"));
  const report = join(dir, "report.json");
  const list = join(dir, "allowlist.json");
  writeFileSync(
    report,
    JSON.stringify({ advisories: Object.fromEntries(advisories.map((a, i) => [String(i), a])) }),
  );
  writeFileSync(list, JSON.stringify(allowlist));
  const run = spawnSync(
    process.execPath,
    [SCRIPT, "--report", report, "--allowlist", list, "--today", "2027-01-15"],
    { encoding: "utf8" },
  );
  return { status: run.status, output: run.stdout + run.stderr };
}

describe("the production audit check (scripts/audit-check.mjs)", () => {
  it("fails on a high advisory the allowlist does not list, naming it", () => {
    const result = check([advisory("GHSA-aaaa-bbbb-cccc", "high")], []);

    expect(result.status).toBe(1);
    expect(result.output).toContain("not allowlisted: GHSA-aaaa-bbbb-cccc (high)");
  });

  it("passes a critical advisory listed with a review date still ahead", () => {
    const result = check(
      [advisory("GHSA-aaaa-bbbb-cccc", "critical")],
      [{ id: "GHSA-aaaa-bbbb-cccc", reason: "not reached", review: "2027-02-01" }],
    );

    expect(result.status).toBe(0);
  });

  it("fails on a listed advisory once its review date has come", () => {
    const result = check(
      [advisory("GHSA-aaaa-bbbb-cccc", "high")],
      [{ id: "GHSA-aaaa-bbbb-cccc", reason: "not reached", review: "2027-01-15" }],
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain("past its review date 2027-01-15");
  });

  it("passes moderate and low advisories without a listing", () => {
    const result = check(
      [advisory("GHSA-aaaa-bbbb-cccc", "moderate"), advisory("GHSA-dddd-eeee-ffff", "low")],
      [],
    );

    expect(result.status).toBe(0);
  });

  it("refuses an allowlist entry with no reason", () => {
    const result = check([], [{ id: "GHSA-aaaa-bbbb-cccc", reason: "", review: "2027-02-01" }]);

    expect(result.status).toBe(1);
    expect(result.output).toContain("needs an id, a reason and a review date");
  });

  it("is a step of the static job on every pull request, reading the committed allowlist", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const allowlist: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, ".github/audit-allowlist.json"), "utf8"),
    );

    expect(ci).toMatch(/static:[\s\S]*?run: pnpm run audit:prod[\s\S]*?\n {2}unit:/);
    expect(pkg.scripts["audit:prod"]).toBe("node scripts/audit-check.mjs");
    expect(Array.isArray(allowlist)).toBe(true);
  });
});
