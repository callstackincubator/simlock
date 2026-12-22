#!/usr/bin/env node
// `node .agents/scripts/runnable.mjs <feature> [--world <f>]`: which of a feature's tasks the
// deliver skill may start now (delivery rule 1), so nobody reads the Depends on by hand. It
// prints the Depends on facts of the open sub-issues, each as `B <n> Depends on: ...` or `N
// ...` (as spec-lint.mjs does): a number that does not exist and a cycle block; a closed issue
// is a note; an open issue outside the feature is `depends-outside #<d> (open, feature #<m>)`.
// Then `chain <k> of <t> tasks` (the longest Depends on path, counted in tasks, over every
// sub-issue), one `waiting #<t>: <why>` line per open task it leaves out, and last `runnable:
// #<a> #<b>` (or `runnable: none`).
//
// --after <ready PR> prints one unclaimed next task or none for the feature owner.
// Never advance past a draft, an incomplete graph or an unplanned feature.
//
// A task is runnable when it is open, `task:ready` and unassigned, and every issue under its
// Depends on is closed, or is a sub-issue of this feature with an open PR out of draft that
// closes it. Exit 1 on a cycle or a missing number, 2 on a usage error. `--world <f>` reads
// the issues from a JSON file (see spec-body.mjs) instead of GitHub. The repo is GH_REPO, else
// the origin remote.
//
// `node .agents/scripts/runnable.mjs --bug <n> [--world <f>]`: whether an unattended run may
// start on bug <n> now. It prints `run` and exits 0, or `held: <why>` and exits 1. The bug
// itself must be open, unassigned, and `bug:new` or `bug:ready`. Other issues do not consume its slot.
//
// A claim is quiet when nothing happened on it for 24 hours: the issue, an open PR from its
// `<kind>/<n>` branch, and that branch's last commit are all older.
//
// `node .agents/scripts/runnable.mjs --start <n> [--world <f>]`: whether an unattended delivery
// may start on <n> now, with the same `run` or `held: <why>` answer. <n> must be open,
// unassigned, and one of:
//
//   feature:planned  with a runnable task and no task under a live claim
//   task:ready       with no open parent (a feature's task starts with its feature) and every
//                    Depends on closed
//   refactor:ready
//   bug:ready        without `fast-track` (the run that triaged that one delivers it), and
//                    passing the `--bug` check
//
// --slots <n> lists up to n distinct eligible starts for the chief of staff after
// pick-machine has assigned the agreed capacity. It never claims or launches work.
// Claims hold their own feature. Only pick-machine decides available capacity.
//
// `node .agents/scripts/runnable.mjs --next [--world <f>]`: prints `run #<n>` for the lowest
// number `--start` lets run, or `held: <why>`.
//
// With `--world`, the open PRs are its `pulls`: `[{ number, head, fork, updatedAt }]`, an
// issue may carry `updatedAt`, `branches` maps a branch to its last commit's time, and `now`
// is the time of the run. A missing time counts as now.
import { execFileSync } from "node:child_process";

import { dependsOn, graph, issues, printFinding, readWorld } from "./spec-body.mjs";
import { option, repository } from "./cli-args.mjs";

const USAGE =
  "usage: runnable.mjs <feature> | --bug <n> | --start <n> | --next | --slots <n>  [--world <f>]";
const START_LABELS = ["feature:planned", "task:ready", "refactor:ready", "bug:ready"];
const CLAIM_KIND = /^(bug|task|refactor):/;
// why: of the 412 claims of 2026-10-31..11-28 that ended in a merge or a release by hand, the
// longest went quiet for 20.9 h; the 8 the three-day job released had been quiet 73 h or more.
const QUIET_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;

const args = process.argv.slice(2);
const mode = ["--bug", "--start", "--next", "--slots"].find((m) => args.includes(m)) ?? "feature";
const word = { feature: args[0], "--next": "0" }[mode] ?? option(mode);
if (!/^\d+$/.test(word ?? "")) {
  console.error(USAGE);
  process.exit(2);
}
const target = Number(word);
const world = readWorld(option("--world"));
const now = Date.parse(world?.now ?? new Date().toISOString());
let pullsRead = null;

if (mode === "--bug") answer(bugHold(target), "run");
if (mode === "--start") answer(startHold(target, queue()), "run");
if (mode === "--slots") listSlots(target);
if (mode === "--next") {
  const view = queue();
  const first = view.waiting.find((issue) => ownHold(issue, view) === null);
  if (first === undefined) answer("nothing waits to start", "");
  answer(null, `run #${first.number}`);
}

const feature = readFeature(target);
if (feature === null) {
  console.error(`runnable: #${target} does not exist`);
  process.exit(2);
}
if (args.includes("--after")) {
  const pr = Number(option("--after"));
  const ready = feature.tasks.some((task) =>
    task.prs.some((pull) => pull.number === pr && !pull.draft),
  );
  if (!ready || !feature.planned || feature.result.findings.some((f) => f.level === "B"))
    answer("verify the feature graph and its ready PR before continuing");
  const next = feature.tasks.find((t) => !t.prs.length && feature.ready.includes(t.number));
  answer(null, next?.number ?? "none");
}
for (const f of feature.result.findings) printFinding(f);
if (feature.result.chain !== null) {
  console.log(`chain ${feature.result.chain} of ${feature.tasks.length} tasks`);
}
for (const [task, why] of feature.waits) {
  if (why !== null) console.log(`waiting #${task}: ${why}`);
}
console.log(
  `runnable: ${feature.ready.length > 0 ? feature.ready.map((t) => `#${t}`).join(" ") : "none"}`,
);
process.exit(feature.result.findings.some((f) => f.level === "B") ? 1 : 0);

function answer(why, run) {
  console.log(why === null ? run : `held: ${why}`);
  process.exit(why === null ? 0 : 1);
}

function readFeature(n) {
  const root = issues([n], world).get(n);
  if (root === undefined) return null;
  const tasks = [...issues(root.subIssues, world).values()];
  const open = tasks.filter((t) => t.state === "open");
  const known = issues(
    open.flatMap((t) => dependsOn(t.body)),
    world,
  );
  const result = graph(tasks, known);
  const subs = new Map(tasks.map((t) => [t.number, t]));
  const waits = open.map((task) => [task.number, blocker(task, subs, known)]);
  const free = waits.filter(([, why]) => why === null).map(([task]) => task);
  const planned =
    root.state === "open" &&
    root.labels.includes("feature:planned") &&
    tasks.length === root.subIssues.length;
  return { result, tasks, waits, planned, ready: result.cycle === null ? free : [] };
}

function blocker(task, subs, known) {
  if (!task.labels.includes("task:ready")) {
    return `labelled ${task.labels.filter((l) => l.startsWith("task:")).join(", ") || "no task label"}`;
  }
  if (task.assignees.length > 0) return `assigned to ${task.assignees.join(", ")}`;
  const waits = dependsOn(task.body).filter((d) => !settled(d, subs, known));
  return waits.length === 0 ? null : `on ${waits.map((d) => describe(d, subs, known)).join(", ")}`;
}

function settled(dep, subs, known) {
  const target = subs.get(dep) ?? known.get(dep);
  if (target === undefined) return false;
  if (target.state === "closed") return true;
  return subs.has(dep) && target.prs.some((p) => !p.draft);
}

function describe(dep, subs, known) {
  const target = subs.get(dep) ?? known.get(dep);
  if (target === undefined) return `#${dep} (does not exist)`;
  if (!subs.has(dep)) return `#${dep} (open, outside this feature)`;
  return `#${dep} (${target.prs.length === 0 ? "no PR" : "PR in draft"})`;
}

function bugHold(n) {
  const self = issues([n], world).get(n);
  if (self === undefined) return `#${n} does not exist`;
  if (self.state !== "open") return `#${n} is closed`;
  if (self.assignees.length > 0) return `#${n} is assigned to ${self.assignees.join(", ")}`;
  if (!self.labels.some((l) => l === "bug:new" || l === "bug:ready")) {
    return `#${n} carries ${stateLabels(self)}, not bug:new or bug:ready`;
  }
  return null;
}

function stateLabels(issue) {
  return issue.labels.filter((l) => /^\w+:/.test(l)).join(", ") || "no state label";
}

// why: a session that died keeps its issue assigned until the three-day job releases it, and
// until then it would hold the whole feature.
function quiet(number, kind, updatedAt) {
  const branch = `${kind}/${number}`;
  const seen = [updatedAt];
  for (const pull of openPulls()) if (!pull.fork && pull.head === branch) seen.push(pull.updatedAt);
  const old = (iso) =>
    iso !== undefined && iso !== null && now - Date.parse(iso) > QUIET_HOURS * HOUR_MS;
  return seen.every(old) && old(branchStamp(branch) ?? seen[0]);
}

function branchStamp(branch) {
  if (world !== null) return world.branches?.[branch] ?? null;
  try {
    return api(`branches/${branch}`).commit.commit.committer.date;
  } catch (error) {
    if (/HTTP 404/.test(String(error.stderr))) return null;
    throw error;
  }
}

function queue() {
  const open = openIssues();
  const roots = new Map();
  for (const issue of open) {
    const kind = issue.labels.find((l) => CLAIM_KIND.test(l))?.split(":")[0];
    if (!issue.parent || kind === undefined || issue.assignees.length === 0) continue;
    if (quiet(issue.number, kind, issue.updatedAt)) continue;
    const root = issue.parent;
    roots.set(root, [...(roots.get(root) ?? []), issue.number]);
  }
  const waiting = open
    .filter((i) => i.assignees.length === 0 && i.labels.some((l) => START_LABELS.includes(l)))
    .sort((a, b) => a.number - b.number);
  return { byNumber: new Map(open.map((i) => [i.number, i])), roots, waiting };
}

function listSlots(count) {
  if (!Number.isSafeInteger(count) || count < 1) {
    console.error(USAGE);
    process.exit(2);
  }
  const view = queue();
  const starts = [];
  for (const issue of view.waiting) {
    if (ownHold(issue, view) === null) starts.push("run #" + issue.number);
    if (starts.length === count) break;
  }
  answer(starts.length ? null : "nothing waits to start", starts.join("\n"));
}

function startHold(n, view) {
  const self = view.byNumber.get(n);
  if (self === undefined) return `#${n} is not an open issue`;
  return ownHold(self, view);
}

function ownHold(issue, view) {
  const n = issue.number;
  if (issue.assignees.length > 0) return `#${n} is assigned to ${issue.assignees.join(", ")}`;
  const label = issue.labels.find((l) => START_LABELS.includes(l));
  if (label === undefined)
    return `#${n} carries ${stateLabels(issue)}, not ${START_LABELS.join(", ")}`;
  if (view.roots.has(n)) {
    return `#${n} is being delivered: ${view.roots
      .get(n)
      .map((t) => `#${t}`)
      .join(", ")} assigned`;
  }
  return kindHold(label, issue, view);
}

function kindHold(label, issue, view) {
  const n = issue.number;
  if (label === "task:ready") return taskHold(issue, view);
  if (label === "feature:planned" && readFeature(n).ready.length === 0) {
    return `#${n} has no runnable task; runnable.mjs ${n} says why`;
  }
  if (label !== "bug:ready") return null;
  return issue.labels.includes("fast-track")
    ? `#${n} carries fast-track; the run that triaged it delivers it, or the Bug sweep`
    : bugHold(n);
}

function taskHold(issue, view) {
  const n = issue.number;
  if (view.byNumber.has(issue.parent)) {
    return `#${n} is a task of #${issue.parent}; it starts with its feature`;
  }
  const depends = dependsOn(issues([n], world).get(n).body);
  const known = issues(depends, world);
  const waits = depends.filter((d) => known.get(d)?.state !== "closed");
  return waits.length === 0 ? null : `#${n} waits on ${waits.map((d) => `#${d}`).join(", ")}`;
}

function api(path, fields = []) {
  const out = execFileSync(
    "gh",
    ["api", "-X", "GET", `repos/${repository()}/${path}`, ...fields.flatMap((f) => ["-f", f])],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out);
}

function paged(path, fields) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = api(path, [...fields, "per_page=100", `page=${page}`]);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

function openIssues() {
  if (world !== null) {
    const numbers = Object.keys(world).filter((k) => /^\d+$/.test(k));
    return [...issues(numbers.map(Number), world).values()].filter((i) => i.state === "open");
  }
  return paged("issues", ["state=open"])
    .filter((i) => i.pull_request === undefined)
    .map((i) => ({
      number: i.number,
      labels: i.labels.map((l) => l.name),
      assignees: i.assignees.map((a) => a.login),
      parent: i.parent_issue_url ? Number(i.parent_issue_url.split("/").pop()) : null,
      updatedAt: i.updated_at,
    }));
}

function openPulls() {
  if (pullsRead !== null) return pullsRead;
  if (world !== null) return (pullsRead = world.pulls ?? []);
  const nwo = repository();
  pullsRead = paged("pulls", ["state=open"]).map((p) => ({
    number: p.number,
    head: p.head.ref,
    // why: a fork that was deleted leaves `head.repo` null; that PR is still a fork's.
    fork: (p.head.repo?.full_name ?? "").toLowerCase() !== nwo.toLowerCase(),
    updatedAt: p.updated_at,
  }));
  return pullsRead;
}
