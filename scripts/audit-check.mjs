#!/usr/bin/env node
// `node scripts/audit-check.mjs [--report <file>] [--allowlist <file>] [--today <YYYY-MM-DD>]`:
// fails when the production dependency tree has a high or critical advisory that
// .github/audit-allowlist.json does not list. The report is `pnpm audit --prod --audit-level high --json`, run here
// unless --report names a saved one. Each allowlist entry is `{ id, reason, review }`: `id` is the
// GHSA id, `reason` says why it may ship, and from its `review` date on the entry no longer
// covers the finding, so CI fails until someone looks again.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BLOCKING = new Set(["high", "critical"]);

function option(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

function auditReport() {
  const saved = option("--report");
  if (saved !== undefined) return readFileSync(saved, "utf8");
  try {
    return execFileSync("pnpm", ["audit", "--prod", "--audit-level", "high", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    // why: pnpm audit exits 1 when it finds an advisory at --audit-level or above; the report is still on stdout.
    if (typeof error.stdout === "string" && error.stdout.trim().startsWith("{"))
      return error.stdout;
    throw error;
  }
}

function readAllowlist(path) {
  const entries = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(entries)) throw new Error(`${path} is not a JSON array`);
  for (const entry of entries) {
    const complete =
      typeof entry?.id === "string" &&
      typeof entry.reason === "string" &&
      entry.reason.trim() !== "" &&
      /^\d{4}-\d{2}-\d{2}$/.test(entry.review ?? "");
    if (!complete) {
      throw new Error(
        `${path}: each entry needs an id, a reason and a review date: ${JSON.stringify(entry)}`,
      );
    }
  }
  return entries;
}

const allowlist = readAllowlist(
  option("--allowlist") ?? join(REPO_ROOT, ".github", "audit-allowlist.json"),
);
const today = option("--today") ?? new Date().toISOString().slice(0, 10);
const report = JSON.parse(auditReport());
const findings = Object.values(report.advisories ?? {}).filter((advisory) =>
  BLOCKING.has(advisory.severity),
);

let failed = 0;
for (const advisory of findings) {
  const id = advisory.github_advisory_id;
  const entry = allowlist.find((candidate) => candidate.id === id);
  const label = `${id} (${advisory.severity}) in ${advisory.module_name} ${advisory.vulnerable_versions}: ${advisory.url}`;
  if (entry === undefined) {
    console.error(`not allowlisted: ${label}`);
    failed += 1;
  } else if (entry.review <= today) {
    console.error(`allowlist entry past its review date ${entry.review}: ${label}`);
    failed += 1;
  } else {
    console.log(`allowlisted until ${entry.review}: ${label} — ${entry.reason}`);
  }
}

if (failed > 0) {
  console.error(
    `${failed} production advisory finding(s) at high or above. Upgrade the dependency, or add the id to .github/audit-allowlist.json with a reason and a review date.`,
  );
  process.exit(1);
}
console.log(
  `pnpm audit --prod: no unlisted finding at high or above (${findings.length} allowlisted).`,
);
