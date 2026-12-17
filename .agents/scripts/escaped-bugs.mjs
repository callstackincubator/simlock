#!/usr/bin/env node
// `node .agents/scripts/escaped-bugs.mjs [--since <YYYY-MM-DD>]` (default 7 days ago): the bugs
// that escaped to `main` and were fixed since that date, for the weekly `recurring-findings`
// routine to class. One block per issue that carries a `bug:` label, was closed as completed
// since the date by a merged PR, and has no comment whose first line is `## Escaped`; blocks
// apart by a blank line, in issue order:
//
//   #2516 a seeded lease reports the wrong image tag
//   found by: release e2e | triage of #<m> | slow lane | a person
//   seen on: device
//   fix: #2520 1a2b3c4d5
//   changed: src/daemon/dispatcher-seed.ts:40-44, website/src/content/docs/x.mdx:12-12, +3 more
//   origin: 9f8e7d6c5 #2401 feat(daemon): seed leases (5 lines)
//
// `found by` is the first of: the body names a release e2e run or scenario, /found while triaging #(\d+)/i,
// /slow.lane|nightly/i, else a person. `seen on` is the value of a `Seen on: ` line in the
// body, else in the last comment with a `## Root cause` heading (the triage report), else `not
// stated`. `fix` is the merged PR that closed the issue, and its squash commit: the PR whose
// merge commit is the issue's `closed` event's commit, else the last one merged by the time the
// issue closed whose `bug/<n>` branch or `Closes #<n>` body names it (as fast-track.mjs counts
// them). `changed` is the old side of `git diff <fix>^1 <fix>` outside tests (`*.test.ts(x)`,
// `e2e/`), as line ranges, the line before an insertion for a hunk that only adds, at most 8
// then `+<k> more`; `unknown (commit not fetched)` when the clone lacks the commit, which then
// prints no origin, and `none outside tests` when the fix changed only tests. Each `origin`
// line is a commit that `git blame -l -w <fix>^1` gives those lines, most lines first, at most
// 5, with the PR from its `(#<n>)` subject suffix, else `no PR`. The last line is always
// `escaped-bugs: <b> bugs since <date>`.
//
// `node .agents/scripts/escaped-bugs.mjs --count [--weeks <n>]` (default 4): reads the
// `## Escaped` comment of every such bug closed in the last <n> weeks (`Class:` one of
// ESCAPED_CLASSES, `Missed by:` one of ESCAPED_STAGES, from body-rules.mjs) and prints a tab
// separated table: the line `class\tmissed by\tbugs\tissues`, then each pair with three or more
// bugs, most first, `<class>\t<missed by>\t<count>\t#a #b #c`, then `escaped-bugs: <n> bugs
// classed, <m> not classed, in <weeks> weeks`. A comment whose class or stage is not in the
// lists is not classed; a bug with no comment is not counted.
//
// The repo is GH_REPO, else the origin remote's; git runs in the working directory. It calls
// repo-scoped REST only: a cloud session's GitHub proxy refuses GraphQL.
import { execFileSync } from "node:child_process";

import { ESCAPED_CLASSES, ESCAPED_STAGES } from "./body-rules.mjs";
import { option, repository } from "./cli-args.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSES = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s+#(\d+)/gi;
const TEST = /\.test\.tsx?$|^e2e\//;
const MIN_BUGS = 3;
const MAX_RANGES = 8;
const MAX_ORIGINS = 5;

const args = process.argv.slice(2);
const counting = args.includes("--count");
const weeks = Number(option("--weeks") ?? 4);
const sinceDay = option("--since") ?? new Date(Date.now() - 7 * DAY_MS).toISOString().slice(0, 10);
if (
  !/^\d{4}-\d{2}-\d{2}$/.test(sinceDay) ||
  !(Number.isInteger(weeks) && weeks > 0) ||
  (counting && args.includes("--since"))
) {
  console.error("usage: escaped-bugs.mjs [--since <YYYY-MM-DD>] | --count [--weeks <n>]");
  process.exit(64);
}
const nwo = repository();

if (counting) count();
else list();

function list() {
  const since = Date.parse(`${sinceDay}T00:00:00Z`);
  const merged = mergedSince(since - DAY_MS);
  let printed = 0;
  for (const issue of closedBugs(since)) {
    const comments = paged(`issues/${issue.number}/comments`);
    if (comments.some((c) => escapedComment(c.body))) continue;
    const fix = fixOf(issue, merged);
    if (fix === null) continue;
    console.log([`#${issue.number} ${issue.title}`, ...facts(issue, comments, fix)].join("\n"));
    console.log("");
    printed += 1;
  }
  console.log(`escaped-bugs: ${printed} bugs since ${sinceDay}`);
}

function count() {
  const pairs = new Map();
  let classed = 0;
  let unclassed = 0;
  for (const issue of closedBugs(Date.now() - weeks * 7 * DAY_MS)) {
    const record = paged(`issues/${issue.number}/comments`)
      .map((c) => escapedComment(c.body))
      .find((lines) => lines !== null);
    if (record === undefined) continue;
    const value = (name) =>
      record.flatMap((l) => new RegExp(`^${name}: (.+?)\\s*$`).exec(l.trim())?.slice(1) ?? [])[0];
    const cls = value("Class");
    const stage = value("Missed by");
    if (!ESCAPED_CLASSES.includes(cls) || !ESCAPED_STAGES.includes(stage)) {
      unclassed += 1;
      continue;
    }
    classed += 1;
    const key = `${cls}\t${stage}`;
    pairs.set(key, [...(pairs.get(key) ?? []), issue.number]);
  }
  console.log("class\tmissed by\tbugs\tissues");
  const rows = [...pairs.entries()]
    .filter(([, bugs]) => bugs.length >= MIN_BUGS)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [key, bugs] of rows) {
    const issues = bugs
      .sort((a, b) => a - b)
      .map((n) => `#${n}`)
      .join(" ");
    console.log(`${key}\t${bugs.length}\t${issues}`);
  }
  console.log(`escaped-bugs: ${classed} bugs classed, ${unclassed} not classed, in ${weeks} weeks`);
}

function escapedComment(body) {
  const lines = String(body ?? "")
    .replace(/\r/g, "")
    .split("\n");
  return lines[0]?.trim() === "## Escaped" ? lines : null;
}

function closedBugs(since) {
  const iso = new Date(since).toISOString();
  return paged("issues", { state: "closed", since: iso, sort: "updated", direction: "desc" })
    .filter(
      (i) =>
        i.pull_request === undefined &&
        i.state_reason === "completed" &&
        Date.parse(i.closed_at ?? "") >= since &&
        (i.labels ?? []).some((l) => String(l.name ?? l).startsWith("bug:")),
    )
    .sort((a, b) => a.number - b.number);
}

// why: a PR fixes the bug its `bug/<n>` branch names and every issue its body closes, as
// fast-track.mjs reads them; a squash merge leaves the issue's `closed` event with no commit.
function mergedSince(since) {
  const merged = [];
  for (let page = 1; ; page++) {
    const batch = get("pulls", { state: "closed", sort: "updated", direction: "desc", page });
    for (const p of batch) {
      if (!(Date.parse(p.merged_at ?? "") >= since)) continue;
      const bugs = new Set([
        ...(/^bug\/(\d+)$/.exec(p.head?.ref ?? "")?.slice(1) ?? []),
        ...[...(p.body ?? "").matchAll(CLOSES)].map((m) => m[1]),
      ]);
      merged.push({ ...p, bugs: [...bugs].map(Number) });
    }
    if (batch.length < 100 || Date.parse(batch.at(-1).updated_at) < since) return merged;
  }
}

function fixOf(issue, merged) {
  const closed = paged(`issues/${issue.number}/events`)
    .filter((e) => e.event === "closed")
    .at(-1);
  const byCommit = merged.find((p) => closed?.commit_id && p.merge_commit_sha === closed.commit_id);
  if (byCommit !== undefined) return byCommit;
  // why: a PR merged after the issue closed did not close it, and a minute covers the gap
  // between a merge and the close it causes.
  const by = Date.parse(issue.closed_at) + 60_000;
  const naming = merged
    .filter((p) => p.bugs.includes(issue.number) && Date.parse(p.merged_at) <= by)
    .sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
  return naming[0] ?? null;
}

function facts(issue, comments, fix) {
  const body = issue.body ?? "";
  const triaged = /found while triaging #(\d+)/i.exec(body);
  const foundBy = /release (?:e2e|scenario\b)|scenario:\s*e2e\/release\//i.test(body)
    ? "release e2e"
    : triaged !== null
      ? `triage of #${triaged[1]}`
      : /slow.lane|nightly/i.test(body)
        ? "slow lane"
        : "a person";
  const report = comments.filter((c) => /^## Root cause\s*$/m.test(c.body ?? "")).at(-1);
  const seenOn = seen(body) ?? seen(report?.body) ?? "not stated";
  const sha = fix.merge_commit_sha;
  const out = [
    `found by: ${foundBy}`,
    `seen on: ${seenOn}`,
    `fix: #${fix.number} ${sha.slice(0, 9)}`,
  ];
  if (!hasCommit(sha)) return [...out, "changed: unknown (commit not fetched)"];
  const ranges = oldRanges(sha);
  if (ranges.length === 0) return [...out, "changed: none outside tests"];
  const shown = ranges.slice(0, MAX_RANGES).map((r) => `${r.path}:${r.start}-${r.end}`);
  if (ranges.length > MAX_RANGES) shown.push(`+${ranges.length - MAX_RANGES} more`);
  return [...out, `changed: ${shown.join(", ")}`, ...origins(sha, ranges)];
}

function seen(text) {
  return /^Seen on: (.+?)\s*$/m.exec(String(text ?? "").replace(/\r/g, ""))?.[1] ?? null;
}

function hasCommit(sha) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function oldRanges(sha) {
  const diff = execFileSync("git", ["diff", "-U0", "--no-color", `${sha}^1`, sha], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const ranges = [];
  let path = null;
  for (const line of diff.split("\n")) {
    const file = /^--- (?:a\/(.+)|\/dev\/null)$/.exec(line);
    if (file !== null) path = file[1] && !TEST.test(file[1]) ? file[1] : null;
    const hunk = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (hunk === null || path === null) continue;
    const start = Number(hunk[1]);
    const length = Number(hunk[2] ?? 1);
    // why: a hunk that only adds has no old lines; the line it follows is the code it extends.
    if (length === 0) ranges.push({ path, start: Math.max(start, 1), end: Math.max(start, 1) });
    else ranges.push({ path, start, end: start + length - 1 });
  }
  return ranges;
}

function origins(sha, ranges) {
  const commits = new Map();
  for (const { path, start, end } of ranges) {
    let blame;
    try {
      blame = execFileSync(
        "git",
        ["blame", "-l", "-w", "--line-porcelain", `${sha}^1`, "-L", `${start},${end}`, "--", path],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
      );
    } catch {
      // why: an insertion at the top of an empty file names a line the old side lacks.
      continue;
    }
    let current = null;
    for (const line of blame.split("\n")) {
      const header = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
      if (header !== null) {
        current = commits.get(header[1]) ?? { sha: header[1], lines: 0, subject: "" };
        current.lines += 1;
        commits.set(header[1], current);
      } else if (current !== null && line.startsWith("summary ")) {
        current.subject = line.slice("summary ".length);
      }
    }
  }
  return [...commits.values()]
    .sort((a, b) => b.lines - a.lines)
    .slice(0, MAX_ORIGINS)
    .map((c) => {
      const pr = /\s*\(#(\d+)\)$/.exec(c.subject);
      const subject = pr === null ? c.subject : c.subject.slice(0, pr.index);
      return `origin: ${c.sha.slice(0, 9)} ${pr === null ? "no PR" : `#${pr[1]}`} ${subject} (${c.lines} lines)`;
    });
}

function paged(path, fields = {}) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = get(path, { ...fields, page });
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

function get(path, fields) {
  const flags = Object.entries({ per_page: 100, ...fields }).flatMap(([k, v]) => [
    "-f",
    `${k}=${v}`,
  ]);
  const out = execFileSync("gh", ["api", "-X", "GET", `repos/${nwo}/${path}`, ...flags], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}
