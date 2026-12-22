import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("fails on a critical advisory the allowlist does not list, naming it", () => {
    const result = check([advisory("GHSA-aaaa-bbbb-cccc", "critical")], []);

    expect(result.status).toBe(1);
    expect(result.output).toContain("not allowlisted: GHSA-aaaa-bbbb-cccc (critical)");
  });

  it("passes a critical advisory listed with a review date still ahead, citing the listing", () => {
    const result = check(
      [advisory("GHSA-aaaa-bbbb-cccc", "critical")],
      [{ id: "GHSA-aaaa-bbbb-cccc", reason: "not reached", review: "2027-02-01" }],
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("allowlisted until 2027-02-01: GHSA-aaaa-bbbb-cccc (critical)");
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

  it("is an unconditional step of the static job, and the workflow has a pull_request trigger", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8").replaceAll(
      "\r\n",
      "\n",
    );
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const triggers = /^on:\n((?: {2}.*\n)+)/m.exec(ci)?.[1] ?? "";
    const job = /^ {2}static:\n((?: {4}.*\n|\n)+)/m.exec(ci)?.[1] ?? "";
    const step = /^ {6}- name: Production dependency audit\n((?: {8}.*\n)+)/m.exec(job)?.[1] ?? "";

    expect(triggers).toMatch(/^ {2}pull_request:$/m);
    expect(job).not.toMatch(/^ {4}if:/m);
    expect(step).toBe(
      "        if: ${{ !cancelled() && steps.install.outcome == 'success' }}\n" +
        "        run: pnpm run audit:prod\n",
    );
    expect(pkg.scripts["audit:prod"]).toBe("node scripts/audit-check.mjs");
  });

  it("reads .github/audit-allowlist.json beside the script when no --allowlist is given", () => {
    dir = mkdtempSync(join(tmpdir(), "audit-check-"));
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, ".github"));
    copyFileSync(SCRIPT, join(dir, "scripts", "audit-check.mjs"));
    const report = join(dir, "report.json");
    writeFileSync(
      report,
      JSON.stringify({ advisories: { "0": advisory("GHSA-aaaa-bbbb-cccc", "high") } }),
    );
    const run = (allowlist: object[]) => {
      writeFileSync(join(dir!, ".github", "audit-allowlist.json"), JSON.stringify(allowlist));
      return spawnSync(
        process.execPath,
        [join(dir!, "scripts", "audit-check.mjs"), "--report", report, "--today", "2027-01-15"],
        { encoding: "utf8" },
      ).status;
    };

    expect(run([])).toBe(1);
    expect(run([{ id: "GHSA-aaaa-bbbb-cccc", reason: "not reached", review: "2027-02-01" }])).toBe(
      0,
    );
  });
});
