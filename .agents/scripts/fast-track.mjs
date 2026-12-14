#!/usr/bin/env node
// The fast track (delivery rules 17 and 19): the checks that take a bug from its triage report,
// or a request from its spec brief, to `main` without the maintainer. They read facts, never an
// agent's confidence.
//
//   node .agents/scripts/fast-track.mjs <n>            entry check, after the report or the brief
//   node .agents/scripts/fast-track.mjs <n> --dry-run  the entry decision; changes nothing
//   node .agents/scripts/fast-track.mjs <n> --pr <m>   exit check, before the merge
//
// Entry, a bug: passes when issue <n> is open, carries `bug:new`, has no assignee, has a
// `bug/<n>-repro` branch, its newest triage report says `yes` on all five Fast track lines
// (`FAST_TRACK` in body-rules.mjs) and was posted from an account that can write to the repo
// (an agent posts under a maintainer's), and every comment after that report is an agent's
// from such an account. It then
// adds `bug:ready` and `fast-track`, removes `bug:new`, prints `fast-track: #<n> is bug:ready`
// and exits 0. Otherwise it changes nothing, prints `fast-track: #<n> held: <reasons>` and
// exits 1. With `--dry-run` a pass prints `fast-track: #<n> would be bug:ready` instead. An
// issue whose author cannot write to the repo also gets `fast-track-review`, and the line ends
// ` and fast-track-review (reported by <login>, ...)`: an agent fixes it, the maintainer merges.
//
// Entry, a request: passes when issue <n> is open, carries `request:new` and not `fast-track`,
// has no assignee, its author can write to the repo, its newest comment with a `## Small change`
// section says `yes` on all four lines (`SMALL_CHANGE` in body-rules.mjs) and was posted from an
// account that can write, and every comment after it is an agent's from such an account. It then
// adds `fast-track`, leaves `request:new`, and prints `fast-track: #<n> is a small change`
// (`would be` with `--dry-run`). The maintainer adds `fast-track` by hand to start an outsider's
// request, whose PR the exit then holds.
//
// Exit holds PR <m>, whatever the labels say, when issue <n>'s author cannot write to the repo
// (read from GitHub at that moment): the maintainer merges it by hand. Otherwise it has nothing to
// check, and exits 0, unless the issue carries `fast-track` or `fast-track-review`.
// `fast-track-review` always holds. With `fast-track`, PR <m>
// passes when the source it changes is in one component (`componentOf`; tests, Markdown,
// `docs/` and `e2e/` are not source), it touches neither the protocol version nor an ADR
// (surface-paths.mjs), has no `## Decision taken`
// comment, and fewer than MAX_A_DAY merged PRs closed a `fast-track` issue in the 24 hours before
// (its `bug/<n>` branch or a `Closes #<n>` in its body);
// otherwise the same `held:` line and exit
// 1. `merge-pr.sh` runs it for every issue a PR closes, before CI and again right before the merge. The maintainer lets a held PR
// through by removing the label the line names, or merges it by hand.
//
// Both stop with the same `held:` line while agents are paused (paused.mjs).
//
// It calls repo-scoped REST only, as merge-pr.sh does. The repo is GH_REPO, else the origin
// remote's owner/name.
import { execFileSync } from "node:child_process";

import {
  FAST_TRACK,
  SMALL_CHANGE,
  fastTrackFacts,
  smallChangeFacts,
  writtenByAgent,
} from "./body-rules.mjs";
import { option, repository } from "./cli-args.mjs";
import { stopWhenPaused } from "./paused.mjs";
import { surfaceHits } from "./surface-paths.mjs";

const MAX_A_DAY = 8;
// why: a test proves the code it sits beside or drives, and a doc describes it; a fix that
// changes them in another component still changes one component's behaviour.
const NOT_SOURCE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.mdx?$|^(?:docs|e2e)\//;
const NESTED = new Set(["src", "packages", "vendor"]);
// why: the serious consequences a person reads first; a surface file inside the one component a
// fix changes is not held for its path.
const SERIOUS = new Set(["the protocol version", "an ADR"]);
const CLOSES = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s+#(\d+)/gi;
const DAY_MS = 24 * 60 * 60 * 1000;
// why: a comment counts as an agent's, and a report as real, only from an account that can
// write to the repo; anyone can type the footer or a report's headings into a comment, and
// `author_association` tells an organization's member from an outsider, not what either may
// do in this repo.
const WRITE = new Set(["admin", "write"]);
const permissions = new Map();

const [number] = process.argv.slice(2);
const pr = option("--pr");
const dryRun = process.argv.includes("--dry-run");
if (!/^\d+$/.test(number ?? "") || (process.argv.includes("--pr") && !/^\d+$/.test(pr ?? ""))) {
  console.error("usage: fast-track.mjs <n> [--dry-run | --pr <m>]");
  process.exit(64);
}
const nwo = repository();
stopWhenPaused(nwo, `fast-track: #${number} held:`);
const issue = api("GET", `issues/${number}`);
const labels = issue.labels.map((l) => (typeof l === "string" ? l : l.name));

if (pr !== null) exitCheck();
else if (labels.includes("request:new")) requestEntry();
else entryCheck();

function entryCheck() {
  const holds = [...stateHolds(), ...reportHolds()];
  if (!exists(`branches/bug/${number}-repro`)) holds.push(`bug/${number}-repro does not exist`);
  if (holds.length > 0) held(holds);
  // why: an outsider's report is text nobody with write access wrote, and the fix follows it;
  // the fix is built and reviewed as any other, and a person reads it before it reaches main.
  const review = canWrite(issue)
    ? ""
    : ` and fast-track-review (reported by ${issue.user?.login ?? "an unknown account"}, who cannot write to the repo: the maintainer merges the fix)`;
  if (dryRun) {
    console.log(`fast-track: #${number} would be bug:ready${review}`);
    return;
  }
  const added = ["bug:ready", "fast-track", ...(review === "" ? [] : ["fast-track-review"])];
  api("POST", `issues/${number}/labels`, ...added.flatMap((l) => ["-f", `labels[]=${l}`]));
  // why: the issue-state workflow removes the previous state label too; whoever is second
  // gets a 404, which is the state both want.
  exists(`issues/${number}/labels/bug:new`, "DELETE");
  console.log(`fast-track: #${number} is bug:ready${review}`);
}

function requestEntry() {
  const holds = stateHolds("request:new");
  if (labels.includes("fast-track")) holds.push("it already carries fast-track");
  // why: what the product does next is the maintainer's to choose; an outsider's request is
  // text nobody with write access wrote.
  if (!canWrite(issue)) {
    holds.push(
      `its author ${issue.user?.login ?? "(unknown)"} cannot write to the repo: the maintainer starts it, or adds fast-track`,
    );
  }
  holds.push(
    ...writtenHolds(smallChangeFacts, SMALL_CHANGE, {
      none: "it has no Spec brief with a Small change section",
      name: "brief",
      shape: "its brief has no Small change section with the four lines",
    }),
  );
  if (holds.length > 0) held(holds);
  if (dryRun) {
    console.log(`fast-track: #${number} would be a small change`);
    return;
  }
  api("POST", `issues/${number}/labels`, "-f", "labels[]=fast-track");
  console.log(`fast-track: #${number} is a small change`);
}

function stateHolds(state = "bug:new") {
  const holds = [];
  if (issue.state !== "open") holds.push("the issue is closed");
  if (!labels.includes(state)) {
    holds.push(
      `it carries ${labels.filter((l) => /^\w+:/.test(l)).join(", ") || "no state label"}, not ${state}`,
    );
  }
  if (issue.assignees.length > 0) {
    holds.push(`it is assigned to ${issue.assignees.map((a) => a.login).join(", ")}`);
  }
  return holds;
}

function reportHolds() {
  return writtenHolds(fastTrackFacts, FAST_TRACK, {
    none: "it has no triage report",
    name: "triage report",
    shape: "its report has no Fast track section with the five lines",
  });
}

// why: a report and a brief are trusted the same way: the newest one counts, from an account
// that can write, with no person's word after it.
function writtenHolds(factsOf, names, says) {
  const comments = paged(`issues/${number}/comments`);
  const at = comments.findLastIndex((c) => factsOf(c.body) !== null);
  if (at === -1) return [says.none];
  if (!canWrite(comments[at])) {
    return [`its newest ${says.name} is not from an account that can write to the repo`];
  }
  const facts = factsOf(comments[at].body);
  const holds =
    facts.map((f) => f.name).join("|") === names.join("|")
      ? facts.filter((f) => !f.yes).map((f) => `${f.name}: no — ${f.why}`)
      : [says.shape];
  const agents = (c) => canWrite(c) && writtenByAgent(c.body);
  if (!comments.slice(at + 1).every(agents)) {
    holds.push(`a person commented after the ${says.name === "brief" ? "brief" : "report"}`);
  }
  return holds;
}

function canWrite(written) {
  const login = written.user?.login;
  if (login === undefined) return false;
  if (!permissions.has(login)) {
    const at = `collaborators/${encodeURIComponent(login)}/permission`;
    permissions.set(login, exists(at) ? api("GET", at).permission : "none");
  }
  return WRITE.has(permissions.get(login));
}

function exitCheck() {
  // why: a label can be taken off in more ways than any guard sees; who wrote the issue cannot.
  if (!canWrite(issue)) {
    held(
      [
        `its reporter ${issue.user?.login ?? "(unknown)"} cannot write to the repo, so the maintainer merges PR #${pr}`,
      ],
      " The maintainer merges it by hand.",
    );
  }
  const kept = ["fast-track-review", "fast-track"].filter((l) => labels.includes(l));
  if (kept.length === 0) {
    console.log(`fast-track: #${number} was not fast-tracked; nothing to check`);
    return;
  }
  const holds = [];
  if (kept.includes("fast-track-review")) {
    holds.push(`it carries fast-track-review, so the maintainer merges PR #${pr}`);
  }
  if (kept.includes("fast-track")) holds.push(...fixHolds(), ...dayHolds());
  if (holds.length > 0) {
    held(
      holds,
      ` Remove the ${kept.join(" and ")} label${kept.length > 1 ? "s" : ""} from #${number} to let it merge.`,
    );
  }
  console.log(`fast-track: #${number} PR #${pr} passes the exit check`);
}

function fixHolds() {
  const holds = [];
  const files = paged(`pulls/${pr}/files`).map((f) => f.filename);
  const components = [...new Set(files.filter((f) => !NOT_SOURCE.test(f)).map(componentOf))].sort();
  if (components.length > 1) {
    holds.push(
      `PR #${pr} changes source in ${components.length} components (${components.join(", ")}), and a fast-tracked fix stays in one`,
    );
  }
  for (const { what, path } of surfaceHits(files)) {
    if (SERIOUS.has(what)) holds.push(`PR #${pr} touches ${what} (${path})`);
  }
  if (paged(`issues/${pr}/comments`).some((c) => /^## Decision taken\s*$/m.test(c.body ?? ""))) {
    holds.push(`PR #${pr} has a "Decision taken" comment`);
  }
  return holds;
}

function componentOf(path) {
  const parts = path.split("/");
  if (parts.length === 1) return "the root";
  return NESTED.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

// why: a wrong report shape or a bad day could send many fixes to main before anyone looks;
// the busiest 24 hours of November 2026 had 5.
function dayHolds() {
  const since = Date.now() - DAY_MS;
  const today = [];
  for (const bugs of mergedSince(since)) {
    if (today.length === MAX_A_DAY) break;
    const tracked = bugs.find((bug) =>
      api("GET", `issues/${bug}`).labels.some(
        (l) => (typeof l === "string" ? l : l.name) === "fast-track",
      ),
    );
    if (tracked !== undefined) today.push(`#${tracked}`);
  }
  if (today.length < MAX_A_DAY) return [];
  return [
    `${MAX_A_DAY} fast-track fixes merged in the last 24 hours (${today.join(", ")}), the most a day takes`,
  ];
}

// why: a PR fixes the bug its `bug/<n>` branch names and every issue its body closes (coding
// rule 3 lets one bug PR close several), so one merge counts once for any of them.
function mergedSince(since) {
  const merged = [];
  for (let page = 1; ; page++) {
    const batch = api(
      "GET",
      "pulls",
      ...["state=closed", "sort=updated", "direction=desc", "per_page=100", `page=${page}`].flatMap(
        (f) => ["-f", f],
      ),
    );
    for (const p of batch) {
      if (!(Date.parse(p.merged_at ?? "") >= since)) continue;
      const bugs = new Set([
        ...(/^bug\/(\d+)$/.exec(p.head.ref)?.slice(1) ?? []),
        ...[...(p.body ?? "").matchAll(CLOSES)].map((m) => m[1]),
      ]);
      if (bugs.size > 0) merged.push([...bugs]);
    }
    if (batch.length < 100 || Date.parse(batch.at(-1).updated_at) < since) return merged;
  }
}

function held(holds, how = "") {
  console.error(`fast-track: #${number} held: ${holds.join("; ")}.${how}`);
  process.exit(1);
}

function paged(at) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = api("GET", at, "-f", "per_page=100", "-f", `page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

// why: a missing branch, label or account answers 404, which is an answer here, not a failure.
function exists(at, method = "GET") {
  try {
    execFileSync("gh", ["api", "-X", method, `repos/${nwo}/${at}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch (error) {
    if (/404|Not Found/.test(String(error.stderr))) return false;
    throw error;
  }
}

function api(method, at, ...extra) {
  return JSON.parse(
    execFileSync("gh", ["api", "-X", method, `repos/${nwo}/${at}`, ...extra], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
