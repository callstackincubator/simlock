#!/usr/bin/env node
// `node .agents/scripts/review-ledger.mjs <pr> [--issue <n>] --findings <file.json> --round
// <r>:<sha> [--round <r>:<sha> ...] [--skipped <roles>] [--notes <file>] [--rejected <file>]
// [--incomplete <why>] [--dry-run]`: posts a PR's `## Review ledger` comment
// (.agents/skills/review/REVIEW.md, "Measurement"), writes the PR body's `## Review` section
// (review-section.mjs) and then checks the PR body, so none of them is built or run by hand.
// `--issue` is left out for a PR that closes no issue (delivery rule 19).
//
// For the section: `--skipped spec,claims` names the reviews the diff's kind left out, `--notes`
// a file of the reports' note lines (`- <role>: ...`), `--rejected` a file of the rejected lines
// (`- <role>: <claim> [incorrect|intentional|nonblocking] — <reason>`), `--incomplete` why
// coverage is not complete. --routed reads the T3 attempt journal; otherwise tokens come
// from usage.mjs (`n/a` without a transcript).
//
// The comment: one `Round <r>: <full sha>` line per --round, in the order given (a short sha is
// expanded). <r> is 1, 2 or `fix-check:<trigger>`, the trigger being what the checked commits
// answered: `review` findings, red `ci`, a `merge` of the base, a `hardware` loop, the fixes of
// the last counted check (`close-out`) or the `external` findings the gate named; its line is
// `Round fix-check: <full sha> <trigger>`. The review fix-checks after the
// first (REVIEW.md, the cap) are counted on a line `extension: <n>`. Then what
// `review-metrics.mjs --pr <pr> [--issue <n>] --findings <file>` prints, in a code block, then
// the findings file in a `json` code block, then `*Written by an agent.*`. Neither the comment nor the section
// holds a local path (local-paths.mjs rewrites each). It refuses (exit 2,
// nothing posted) a sha that is no commit after fetching the PR's head, a fix-check with no
// trigger, a findings file review-metrics.mjs rejects, a finding with no `round` or a round no
// --round names, and a finding whose `path` is not `path:line` (or `path:line-line`); it warns on stderr when a sha is not in the PR head's history. It updates
// the PR's existing comment headed `## Review ledger`, else posts a new one, prints `ledger:
// updated <comment url>` or `ledger: posted <url>`, sets the body's Review section through
// issue-body.mjs, then runs `pr-body-check.mjs <pr>`, prints its output and exits with its
// code. `--dry-run` prints the comment and the section and does none of it. Usage errors exit
// 2. The repo is GH_REPO, else the origin remote's owner/name.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { option } from "./cli-args.mjs";
import { withoutLocalPaths } from "./local-paths.mjs";
import { reviewSection } from "./review-section.mjs";

const USAGE =
  "usage: review-ledger.mjs <pr> [--issue <n>] --findings <file.json> --round <1|2|fix-check:<ci|merge|review|hardware|close-out|external>>:<sha> [--round ...] [--skipped <roles>] [--notes <file>] [--rejected <file>] [--incomplete <why>] [--dry-run]";
const argv = process.argv.slice(2);
const pr = argv[0];
const issue = option("--issue");
const findingsFile = option("--findings");
const dryRun = argv.includes("--dry-run");
const routed = argv.includes("--routed");
const rounds = argv.flatMap((a, i) => (a === "--round" ? [argv[i + 1] ?? ""] : []));
if (
  !/^\d+$/.test(pr ?? "") ||
  (issue !== null && !/^\d+$/.test(issue)) ||
  findingsFile === null ||
  rounds.length === 0
) {
  refuse(USAGE);
}

const here = dirname(fileURLToPath(import.meta.url));
const run = (cmd, args) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const nwo =
  process.env.GH_REPO ??
  run("git", ["remote", "get-url", "origin"])
    .trim()
    .replace(/\.git$/, "")
    .replace(/.*[/:]([^/:]+\/[^/]+)$/, "$1");

try {
  run("git", ["fetch", "-q", "origin", `+refs/pull/${pr}/head:refs/review-ledger/${pr}`]);
} catch {
  refuse(`cannot fetch PR #${pr}'s head from origin`);
}
const lines = [];
let wrong = null;
let reviewChecks = 0;
for (const round of rounds) {
  const m =
    /^(?:(1|2)|fix-check:(ci|merge|review|hardware|close-out|external)):([0-9a-f]{7,40})$/.exec(
      round,
    );
  if (m === null) {
    wrong = `--round ${round}: want <1|2>:<sha> or fix-check:<ci|merge|review|hardware|close-out|external>:<sha>, the trigger being what the checked commits answered`;
    break;
  }
  const sha = commitOf("--round", round, m[3], `round ${m[1] ?? "fix-check"}`);
  if (sha === null) break;
  if (m[2] === "review") reviewChecks += 1;
  lines.push(m[2] === undefined ? `Round ${m[1]}: ${sha}` : `Round fix-check: ${sha} ${m[2]}`);
}
if (reviewChecks > 1) lines.push(`extension: ${reviewChecks - 1}`);
spawnSync("git", ["update-ref", "-d", `refs/review-ledger/${pr}`]);
if (wrong !== null) refuse(wrong);

let findings;
try {
  findings = JSON.parse(readFileSync(findingsFile, "utf8"));
} catch (error) {
  refuse(`--findings ${findingsFile}: ${error.message}`);
}
const named = new Set(rounds.map((r) => r.split(":")[0]));
for (const f of Array.isArray(findings.findings) ? findings.findings : []) {
  if (f.round === undefined) refuse(`finding ${f.id} has no round`);
  if (!named.has(String(f.round))) {
    refuse(`finding ${f.id} names round ${f.round}, which no --round gives`);
  }
  if (!/\S:[1-9]\d*(?:-\d+)?$/.test(String(f.path ?? ""))) {
    refuse(
      `finding ${f.id} has path ${JSON.stringify(f.path ?? "")}: give the line it is at, as \`path:line\` (\`src/a.ts:12\`)`,
    );
  }
}
const metrics = spawnSync(
  "node",
  [
    join(here, "review-metrics.mjs"),
    "--pr",
    pr,
    ...(issue === null ? [] : ["--issue", issue]),
    ...(routed ? ["--routed"] : []),
    "--findings",
    findingsFile,
  ],
  { encoding: "utf8" },
);
if (metrics.status !== 0) {
  const why = metrics.stderr.split("\n").find((l) => /^\w*Error: /.test(l)) ?? metrics.stderr;
  refuse(`review-metrics.mjs rejected the findings: ${why.trim()}`);
}
// why: review-metrics.mjs wrote each normalised class back to the file, and the ledger posts those.
findings = withoutLocalPaths(JSON.parse(readFileSync(findingsFile, "utf8")));

const comment = [
  "## Review ledger",
  lines.join("\n"),
  `\`\`\`\n${withoutLocalPaths(metrics.stdout.trim())}\n\`\`\``,
  `\`\`\`json\n${JSON.stringify(findings)}\n\`\`\``,
  "*Written by an agent.*",
].join("\n\n");
const usage = /^T3 attempts:/m.test(metrics.stdout)
  ? metrics
  : spawnSync("node", [join(here, "usage.mjs")], { encoding: "utf8" });
const fileText = (name) => (option(name) === null ? "" : readFileSync(option(name), "utf8"));
let section;
try {
  section = withoutLocalPaths(
    reviewSection({
      findings: Array.isArray(findings.findings) ? findings.findings : [],
      rounds: rounds.map((r) => r.split(":")[0]),
      skipped: (option("--skipped") ?? "").split(",").filter(Boolean),
      notes: fileText("--notes"),
      rejected: fileText("--rejected"),
      incomplete: option("--incomplete"),
      tokens: /tokens=([\d.]+)M/.exec(usage.stdout ?? "")?.[1],
      runs: metrics.stdout.split("\n")[0].trim(),
    }),
  );
} catch (error) {
  refuse(error.message);
}
if (dryRun) {
  console.log(`${comment}\n\n## Review\n\n${section}`);
  process.exit(0);
}

// why: `gh api --paginate` follows Link headers to numeric-ID repository URLs, which a cloud
// session's GitHub proxy refuses, so pages are requested by number.
let existing;
for (let page = 1; existing === undefined; page += 1) {
  const batch = JSON.parse(
    run("gh", [
      "api",
      "-X",
      "GET",
      `repos/${nwo}/issues/${pr}/comments`,
      "-f",
      "per_page=100",
      "-f",
      `page=${page}`,
    ]),
  );
  existing = batch.find((c) => /^## Review ledger\s*$/m.test(c.body ?? ""));
  if (batch.length < 100) break;
}
const dir = mkdtempSync(join(tmpdir(), "review-ledger-"));
try {
  const payload = join(dir, "comment.json");
  writeFileSync(payload, JSON.stringify({ body: comment }));
  const [method, path] =
    existing === undefined
      ? ["POST", `issues/${pr}/comments`]
      : ["PATCH", `issues/comments/${existing.id}`];
  const posted = JSON.parse(
    run("gh", ["api", "-X", method, `repos/${nwo}/${path}`, "--input", payload]),
  );
  console.log(`ledger: ${existing === undefined ? "posted" : "updated"} ${posted.html_url}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const sectionDir = mkdtempSync(join(tmpdir(), "review-section-"));
try {
  const file = join(sectionDir, "review.md");
  writeFileSync(file, `${section}\n`);
  process.stdout.write(
    run("node", [join(here, "issue-body.mjs"), pr, "--pr", "set-section", "Review", file]),
  );
} finally {
  rmSync(sectionDir, { recursive: true, force: true });
}

const check = spawnSync("node", [join(here, "pr-body-check.mjs"), pr], { encoding: "utf8" });
process.stdout.write(check.stdout);
process.stderr.write(check.stderr);
process.exit(check.status ?? 1);

// why: null after setting `wrong`, so the fetched ref is deleted before the script refuses.
function commitOf(flag, value, short, what) {
  const full = spawnSync("git", ["rev-parse", "--verify", "-q", `${short}^{commit}`], {
    encoding: "utf8",
  });
  if (full.status !== 0) {
    wrong = `${flag} ${value}: ${short} is no commit here, even after fetching PR #${pr}'s head`;
    return null;
  }
  const sha = full.stdout.trim();
  const reached = spawnSync("git", [
    "merge-base",
    "--is-ancestor",
    sha,
    `refs/review-ledger/${pr}`,
  ]);
  if (reached.status !== 0) {
    console.error(`review-ledger: warning: ${what} ${sha} is not in PR #${pr}'s history`);
  }
  return sha;
}

function refuse(message) {
  console.error(message.startsWith("usage:") ? message : `review-ledger: ${message}`);
  process.exit(2);
}
