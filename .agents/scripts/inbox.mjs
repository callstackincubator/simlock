#!/usr/bin/env node
// The maintainer's inbox: every open issue and PR that waits on a person, not on an agent, with
// the one action it needs, so nobody has to ask the repository what is waiting.
//
//   node .agents/scripts/inbox.mjs [--save] [--digest [--since <iso>]] [--state <file>]
//                                  [--input <file.json>]
//
// The first line is `Inbox: <n> items, <a> new, <g> gone. Changed: yes|no`, compared with the
// snapshot the last `--save` wrote (default: `inbox-state.json` in the clone's git directory, so
// every worktree shares it). Then one `## <section>` per section that has items, oldest first,
// each line `+ #<n> <age>d <label> | <action> | <title>`; `+` marks an item that is new in its
// section, and a last `Gone:` line names what left. The sections:
//
//   decide     a one-click decision: a triage report to read, a blocker to clear, a proposed
//              refactor to set ready or close
//   prs        a PR to review, to merge by hand, to run on hardware, or a routine PR stuck in draft
//   sort       an issue with no <kind>:<state> label, which no automation sees
//   session    work that starts in a session: a request to sort into its lane (delivery rule
//              19), an unfinished spec, a draft task
//   stalled    a claimed issue whose run died, on a usage limit for one: it has an assignee, no
//              `## Handoff` comment newer than the claim, and GitHub has recorded no update of
//              it (a comment) nor of its open PR (a commit, a comment, a body edit) for
//              STALLED_HOURS. The PR is the open one from `<kind>/<n>` or whose body closes the
//              issue. Its label ends with `quiet <h>h`, its action is `restart: start #<n>`
//   run        work an agent may start now: `deliver` on it, or `make-change` on a request the
//              fast track marked a small change. One labelled `queued` (the maintainer queued it
//              for the next free machine) has `queued: ` before its action, and those are
//              listed first
//   decisions  an issue, open or closed, that still marks a decision delivery took as pending
//              the maintainer: in its body, or in a comment when the body has none. It is
//              listed while GitHub recorded an update of the issue in the last DECISION_DAYS:
//              after that, silence has confirmed the decision (delivery rule 21)
//   untriaged  a `bug:new` with no triage report; this one waits on an agent, not on a person
//
// A `task:draft` under a `feature:spec` feature is left out: its feature's line covers it.
//
// `--digest` prints the morning digest first, then a blank line and the list above. The digest
// covers the time since `--since`, else since the last `--digest --save`, else the last 24
// hours:
//
//   Merged with no person  the PRs merged in that time whose body ends with the agent footer
//                          and that carry no comment or review a person wrote (one from an
//                          account that is not a bot, without the footer): `#<n> +<a> -<d>,
//                          <f> files | <title>`
//   Held                   every `decide` and `prs` item: `#<n> <label> | <reason> | <action>`.
//                          The reason is the `no` lines of a bug's newest triage report, the
//                          Blocked on of a blocked issue's newest handoff, or what a PR's
//                          Status says after `Gate:`
//   Decisions taken        each `## Decision taken` comment of that time: `#<n> | <question>
//                          → <taken> | confirm or reverse`, and how many issues still mark one
//                          pending
//   Red main               the runs on `main` pushes of that time that failed, with their
//                          failed jobs, and whether main is red now: red when the newest
//                          finished push run of any active workflow failed, whenever it ran
//                          (a workflow none of whose last 60 push runs finished is named)
//
// GitHub is read through `gh api`: the repository's REST endpoints, the search endpoint for the
// pending decisions and the merged PRs, and `user` for whose inbox it is. --input reads the
// same data from a file instead: { now, me, issues: [{ number, title, state, labels,
// assignees, author, createdAt, updatedAt, claimedAt, handoffAt, parent, pending, triaged,
// report, handoff, pr: null | { draft, head, updatedAt, body } }], runnable: { "<feature>":
// [<task>] } }. `parent` is the number of the issue it is a sub-issue of, or null; `pending` is
// how many decisions it marks pending; `report` and `handoff` are the newest triage report and
// `## Handoff` comment. `updatedAt` is GitHub's time of the issue's last update, `handoffAt`
// when its newest `## Handoff` comment was posted and `claimedAt` when it was last assigned;
// GitHub is asked for those two only for a claimed issue quiet for STALLED_HOURS, and for
// `claimedAt` only when it has a handoff. An issue with no `updatedAt` is never stalled. The digest
// reads three more keys: `since`, `merged: [{ number, title, additions, deletions, files,
// body, notes: [{ bot, body }] }]` (`notes` are the PR's comments and reviews), `decisions:
// [{ number, body }]`, `main: [{ sha, title, workflow, conclusion, createdAt, jobs }]` (`jobs`
// the failed jobs' names) and `newest`: the newest finished push run on main of each active
// workflow, in the shape of `main`, from any time (`conclusion` null when none was found).
//
// A PR from `bug/<n>` whose issue carries `fast-track-review` (an outsider's bug: the fast track
// fixes it, the maintainer merges) is listed under prs once it is out of draft.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fastTrackFacts, handoffPart, writtenByAgent } from "./body-rules.mjs";
import { repository } from "./cli-args.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const DECISION_DAYS = 7;
export const STATE_LABEL = /^(request|bug|feature|task|refactor):/;
const PENDING = "(decided in delivery, pending the maintainer)";
const HANDOFF = /^## Handoff\b/;
const BUG_BRANCH = /^bug\/(\d+)$/;
// why: the Status line is `Implement: ...  Review: ...  Hardware: ...  Gate: ...`
// (deliver SKILL.md), and some bodies bold the label.
const GATE = /(?:^|\s)\**Gate:\**\s*(.+?)\s*$/m;
const DECISION = /^## Decision taken\b/;
const SUMMARY_JOBS = /^(Quality|Console)$/;
const HELD_SECTIONS = ["decide", "prs"];
// why: an ADR PR stays open and ready at the bottom of its feature's stack until the feature
// merges (delivery rule 15), so it waits on nobody.
const ADR_BRANCH = /^feature\/\d+-adr/;
const ROUTINE_BRANCH = /^chore\//;
const STUCK_DRAFT_DAYS = 3;
const HOUR_MS = 60 * 60 * 1000;
const STALLED_HOURS = 3;
const ISSUE_BRANCH = /^[a-z]+\/(\d+)$/;
const QUEUED = "queued";
const SECTIONS = ["decide", "prs", "sort", "session", "stalled", "run", "decisions", "untriaged"];

const ISSUE_RULES = [
  [(i) => i.state !== "open", null, ""],
  [(i) => i.labels.includes("upstream"), null, ""],
  [(i) => i.kindState?.endsWith(":blocked"), "decide", "read the handoff, clear the blocker"],
  [(i) => i.kindState === undefined, "sort", "label it bug:new or request:new"],
  [(i) => i.kindState === "refactor:new", "decide", "set refactor:ready, or close it"],
  [(i) => i.quietHours >= STALLED_HOURS, "stalled", (i) => `restart: start #${i.number}`],
  [(i) => i.assignees.length > 0, null, ""],
  [(i) => i.kindState === "bug:new" && !i.triaged, "untriaged", "an agent triages it"],
  [(i) => i.kindState === "bug:new", "decide", "read the triage report: add bug:ready, or reply"],
  [(i) => i.kindState === "request:new" && i.labels.includes("fast-track"), "run", "make-change"],
  [(i) => i.kindState === "request:new", "session", "route-work, or close it"],
  [(i) => i.kindState === "feature:spec", "session", "spec-session to finish the spec"],
  [(i) => i.kindState === "task:draft" && i.parentState === "feature:spec", null, ""],
  [
    (i) => i.kindState === "task:draft",
    "session",
    "spec-session on its feature, or set task:ready",
  ],
  [(i) => /^(bug|refactor|feature):ready$/.test(i.kindState), "run", "deliver"],
];

const PR_RULES = [
  [
    (p) => p.labels.includes("needs-hardware"),
    "run the slow lane: verify-hardware",
    () => "needs the slow lane",
  ],
  [
    (p) => p.pr.draft && p.mine && ROUTINE_BRANCH.test(p.pr.head) && p.idleDays >= STUCK_DRAFT_DAYS,
    "routine PR stuck in draft: finish or close it",
    (p) => `in draft, quiet for ${Math.floor(p.idleDays)} days`,
  ],
  [(p) => p.pr.draft || ADR_BRANCH.test(p.pr.head), null],
  [
    (p) => p.outsider,
    "ready, not merged: merge it, or read why the gate held it",
    () => "outsider's bug: you merge",
  ],
  [
    (p) => p.mine,
    "ready, not merged: merge it, or read why the gate held it",
    (p) => gateReason(p.pr.body),
  ],
  [() => true, "review it", (p) => `opened by @${p.author}`],
];

const kindState = (issue) => issue?.labels.find((l) => STATE_LABEL.test(l));

// why: an issue with a pending decision is listed for that too, so one issue can be in two
// sections.
export function inboxItems(world) {
  const now = new Date(world.now).getTime();
  const byNumber = new Map(world.issues.map((i) => [i.number, i]));
  const pulls = world.issues.filter((i) => i.pr && i.state === "open");
  const items = [];
  for (const raw of world.issues) {
    const parentState = kindState(byNumber.get(raw.parent));
    const quietHours = claimQuietHours(raw, pulls, now);
    const issue = { ...raw, kindState: kindState(raw), parentState, quietHours };
    const age = Math.floor((now - new Date(issue.createdAt).getTime()) / DAY_MS);
    const base = { number: issue.number, age, title: issue.title };
    const found = issue.pr
      ? prItem(issue, world.me, now, byNumber)
      : issueItem(issue, world.runnable ?? {});
    if (found !== null) items.push({ ...base, ...found });
    const pending = issue.pending ?? 0;
    const settled =
      now - new Date(issue.updatedAt ?? world.now).getTime() >= DECISION_DAYS * DAY_MS;
    if (pending > 0 && !settled) {
      const action = `confirm or reverse ${pending} decision${pending === 1 ? "" : "s"} delivery took`;
      items.push({ ...base, section: "decisions", label: issue.state, action });
    }
  }
  // why: only a `run` item is ever queued, so this moves nothing inside another section.
  const queuedFirst = (a, b) => Number(b.queued ?? false) - Number(a.queued ?? false);
  return items.sort((a, b) => queuedFirst(a, b) || b.age - a.age || a.number - b.number);
}

const time = (iso) => new Date(iso).getTime();
const closes = (body, number) =>
  new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${number}\\b`, "i").test(
    body ?? "",
  );

// why: 0 for an issue nobody claimed, and for one whose run ended in a handoff: neither stalled.
function claimQuietHours(issue, pulls, now) {
  if (issue.pr || issue.assignees.length === 0 || issue.updatedAt === undefined) return 0;
  if (issue.handoffAt && !(time(issue.handoffAt) <= time(issue.claimedAt))) return 0;
  const own = pulls.filter(
    (p) =>
      Number(ISSUE_BRANCH.exec(p.pr.head)?.[1]) === issue.number || closes(p.pr.body, issue.number),
  );
  const last = Math.max(time(issue.updatedAt), ...own.map((p) => time(p.pr.updatedAt)));
  return (now - last) / HOUR_MS;
}

function prItem(issue, me, now, byNumber) {
  const idleDays = (now - new Date(issue.pr.updatedAt).getTime()) / DAY_MS;
  const fixes = byNumber.get(Number(BUG_BRANCH.exec(issue.pr.head)?.[1]));
  const outsider = fixes?.labels.includes("fast-track-review") ?? false;
  const pr = { ...issue, mine: issue.author === me, idleDays, outsider };
  if (pr.state !== "open") return null;
  const rule = PR_RULES.find(([applies]) => applies(pr));
  if (rule[1] === null) return null;
  const label = pr.mine ? "yours" : `@${pr.author}`;
  return { section: "prs", label, action: rule[1], reason: rule[2](pr) };
}

function issueItem(issue, runnable) {
  const found = featureItem(issue, runnable[issue.number] ?? []) ?? ruledItem(issue);
  if (found?.section !== "run" || !issue.labels.includes(QUEUED)) return found;
  return { ...found, action: `queued: ${found.action}`, queued: true };
}

function featureItem(issue, tasks) {
  if (issue.state !== "open" || tasks.length === 0) return null;
  const action = `deliver (runnable: ${tasks.map((t) => `#${t}`).join(" ")})`;
  return { section: "run", label: issue.kindState, action };
}

function ruledItem(issue) {
  const rule = ISSUE_RULES.find(([applies]) => applies(issue));
  if (rule === undefined || rule[1] === null) return null;
  const state = issue.kindState ?? "no label";
  const stalled = rule[1] === "stalled";
  return {
    section: rule[1],
    label: stalled ? `${state} quiet ${Math.floor(issue.quietHours)}h` : state,
    action: stalled ? rule[2](issue) : rule[2],
    reason: stalled ? "no handoff, no activity" : issueReason(issue),
  };
}

const cut = (text, most) => {
  const line = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > most ? `${line.slice(0, most - 1)}…` : line;
};

// why: only a `decide` item's reason is printed, and those are blocked, a triaged bug, or a
// proposed refactor.
function issueReason(issue) {
  if (issue.kindState?.endsWith(":blocked")) return blockedOn(issue.handoff);
  if (issue.kindState === "bug:new") return failedFacts(issue.report);
  return "proposed";
}

function blockedOn(handoff) {
  if (handoff === null || handoff === undefined) return "no handoff found";
  const text = handoffPart(handoff, "Blocked on");
  if (text === null) return "the newest handoff has no Blocked on part";
  if (text === "") return "the newest handoff's Blocked on part is empty";
  return `Blocked on: ${cut(text, 100)}`;
}

function failedFacts(report) {
  if (report === null || report === undefined) return "no triage report found";
  const facts = fastTrackFacts(report) ?? [];
  const held = facts.filter((fact) => !fact.yes);
  if (facts.length === 0) return "the triage report has no Fast track lines";
  if (held.length === 0) return "every Fast track line is yes; the entry check did not run";
  return held.map((fact) => `${fact.name}: no — ${cut(fact.why, 80)}`).join("; ");
}

function gateReason(body) {
  if (body === null || body === undefined) return "no PR body found";
  const gate = GATE.exec(body);
  return gate === null ? "its Status has no Gate part" : cut(`Gate: ${gate[1]}`, 100);
}

const byPerson = (note) => !note.bot && !writtenByAgent(note.body);
const noPerson = (pr) => writtenByAgent(pr.body) && !pr.notes.some(byPerson);
const minute = (iso) => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function mergedLines(merged) {
  const alone = merged.filter(noPerson);
  const lines = [`Merged with no person: ${alone.length} of ${merged.length} merged PRs`];
  for (const pr of alone) {
    const files = `${pr.files} file${pr.files === 1 ? "" : "s"}`;
    lines.push(`  #${pr.number} +${pr.additions} -${pr.deletions}, ${files} | ${pr.title}`);
  }
  return lines;
}

function heldLines(items) {
  const held = items.filter((i) => HELD_SECTIONS.includes(i.section));
  const lines = [`Held: ${held.length}`];
  for (const i of held) lines.push(`  #${i.number} ${i.label} | ${i.reason} | ${i.action}`);
  return lines;
}

// why: delivery writes `**Question:** ...`, `Question (review R3): ...` and `**Question.** ...`.
const afterWord = (body, word) =>
  new RegExp(`^\\**${word}\\b[^:.\\n]*[:.]\\**\\s*(.+)$`, "im").exec(body)?.[1];
const plain = (text, most) => cut(String(text ?? "").replaceAll("**", ""), most);

function decisionLine(decision) {
  const lines = decision.body.split("\n").filter((l) => l.trim() !== "");
  const question = afterWord(decision.body, "Question") ?? lines[1];
  // why: some comments mark the option in place, `- **Leave them out (taken):** ...`.
  const inPlace = /^[-*\d. ]*(.+?)\s*\(taken\)/im.exec(decision.body)?.[1];
  const taken = afterWord(decision.body, "Taken") ?? inPlace ?? "see the comment";
  return `  #${decision.number} | ${plain(question, 110)} → ${plain(taken, 80)} | confirm or reverse`;
}

function decisionLines(decisions, items) {
  const pending = items.filter((i) => i.section === "decisions").length;
  const lines = [`Decisions taken: ${decisions.length} new, ${pending} issues mark one pending`];
  lines.push(...decisions.map(decisionLine));
  return lines;
}

const finished = (run) => run.conclusion === "success" || run.conclusion === "failure";

// why: a window with no push to main says nothing about main, so its state comes from the
// newest finished run of each workflow, whenever it ran.
function mainState(runs) {
  const newest = new Map();
  for (const run of runs.filter(finished)) {
    const seen = newest.get(run.workflow);
    if (seen === undefined || run.createdAt > seen.createdAt) newest.set(run.workflow, run);
  }
  if (newest.size === 0) return "main's state is unknown: no finished run on main was read";
  // why: a run still in progress has no conclusion either; a workflow with a finished run is read.
  const unread = [
    ...new Set(runs.filter((r) => r.conclusion === null).map((r) => r.workflow)),
  ].filter((workflow) => !newest.has(workflow));
  const red = [...newest.values()].filter((r) => r.conclusion === "failure");
  if (red.length > 0) {
    return `main is red now (${red.map((r) => `${r.workflow} at ${r.sha.slice(0, 7)}`).join(", ")})`;
  }
  if (unread.length > 0) {
    return `main is green now but for ${unread.join(", ")}: no finished push run of it was read`;
  }
  return "main is green now";
}

function mainLines(main, newest) {
  const done = main.filter(finished);
  const failed = done.filter((r) => r.conclusion === "failure");
  const lines = [
    `Red main: ${failed.length} of ${done.length} runs on main pushes failed; ${mainState([...main, ...newest])}`,
  ];
  for (const run of failed) {
    const jobs = run.jobs.length > 0 ? run.jobs.join(", ") : "no failed job named";
    lines.push(`  ${run.sha.slice(0, 7)} ${run.workflow}: ${jobs} | ${cut(run.title, 70)}`);
  }
  return lines;
}

export function digestReport(world, items) {
  const since = world.since ?? new Date(new Date(world.now).getTime() - DAY_MS).toISOString();
  return [
    `Digest, ${minute(since)} to ${minute(world.now)}`,
    ...mergedLines(world.merged ?? []),
    ...heldLines(items),
    ...decisionLines(world.decisions ?? [], items),
    ...mainLines(world.main ?? [], world.newest ?? []),
  ].join("\n");
}

// why: with no snapshot (`previous` null) nothing is marked new, or a first run would mark it all.
export function inboxReport(items, previous) {
  const keys = items.map((i) => `${i.section}#${i.number}`);
  const before = new Set(previous ?? keys);
  const gone = [...before].filter((k) => !keys.includes(k));
  const fresh = keys.filter((k) => !before.has(k));
  const changed = fresh.length + gone.length > 0;
  const lines = [
    `Inbox: ${items.length} items, ${fresh.length} new, ${gone.length} gone. Changed: ${changed ? "yes" : "no"}`,
  ];
  for (const section of SECTIONS) {
    const rows = items.filter((i) => i.section === section);
    if (rows.length === 0) continue;
    lines.push("", `## ${section}`);
    for (const i of rows) {
      const mark = fresh.includes(`${section}#${i.number}`) ? "+" : " ";
      lines.push(`${mark} #${i.number} ${i.age}d ${i.label} | ${i.action} | ${i.title}`);
    }
  }
  if (gone.length > 0) lines.push("", `Gone: ${gone.join(", ")}`);
  return { text: lines.join("\n"), keys };
}

function gh(path, fields = {}) {
  const args = Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
  const out = execFileSync("gh", ["api", "-X", "GET", "--paginate", "--slurp", path, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  // why: a list endpoint answers an array per page; the search and Actions endpoints answer an
  // object that holds the list.
  return JSON.parse(out).flatMap(
    (page) => page.items ?? page.workflow_runs ?? page.jobs ?? page.workflows ?? page,
  );
}

const marks = (text) => (text ?? "").split(PENDING).length - 1;

function fetchWorld(now, since) {
  const repo = `repos/${repository()}`;
  const pulls = new Map(
    gh(`${repo}/pulls`, { state: "open", per_page: 100 }).map((p) => [p.number, p]),
  );
  const open = gh(`${repo}/issues`, { state: "open", per_page: 100 });
  // why: delivery marks a decision pending in the issue body, or for a bug in a `## Decision`
  // comment (delivery rule 3), and the issue usually closes with its PR before the maintainer
  // has confirmed it; only the search endpoint finds a closed one, and a comment.
  const q = `repo:${repository()} is:issue "pending the maintainer"`;
  const marked = new Map(gh("search/issues", { q, per_page: 100 }).map((i) => [i.number, i]));
  const closed = [...marked.values()].filter((i) => i.state === "closed");
  const issues = [...open, ...closed].map((i) => {
    const labels = i.labels.map((l) => l.name);
    const pull = pulls.get(i.number);
    return {
      number: i.number,
      title: i.title,
      state: i.state,
      labels,
      assignees: i.assignees.map((a) => a.login),
      author: i.user.login,
      createdAt: i.created_at,
      updatedAt: i.updated_at,
      ...(pull ? {} : claim(repo, i, now)),
      parent: i.parent_issue_url ? Number(i.parent_issue_url.split("/").pop()) : null,
      pending: marked.has(i.number) ? pendingDecisions(repo, i) : 0,
      ...reports(repo, i, labels),
      pr: pull
        ? { draft: pull.draft, head: pull.head.ref, updatedAt: pull.updated_at, body: pull.body }
        : null,
    };
  });
  const features = issues.filter((i) => i.labels.includes("feature:planned")).map((i) => i.number);
  const me = execFileSync("gh", ["api", "user", "-q", ".login"], { encoding: "utf8" }).trim();
  return {
    now: now.toISOString(),
    me,
    issues,
    runnable: Object.fromEntries(features.map(runnable)),
    ...(since === null ? {} : fetchDigest(repo, since)),
  };
}

function fetchDigest(repo, since) {
  const q = `repo:${repository()} is:pr is:merged merged:>=${since}`;
  const merged = gh("search/issues", { q, per_page: 100 }).map((found) => {
    const pr = JSON.parse(
      execFileSync("gh", ["api", `${repo}/pulls/${found.number}`], { encoding: "utf8" }),
    );
    const notes = [
      ...gh(`${repo}/issues/${pr.number}/comments`, { per_page: 100 }),
      ...gh(`${repo}/pulls/${pr.number}/reviews`, { per_page: 100 }),
    ].map((n) => ({ bot: n.user?.type === "Bot", body: n.body ?? "" }));
    return {
      number: pr.number,
      title: pr.title,
      additions: pr.additions,
      deletions: pr.deletions,
      files: pr.changed_files,
      body: pr.body ?? "",
      notes,
    };
  });
  const decisions = gh(`${repo}/issues/comments`, { since, per_page: 100 })
    .filter((c) => c.created_at >= since && DECISION.test(c.body ?? ""))
    .map((c) => ({ number: Number(c.issue_url.split("/").pop()), body: c.body }));
  const runs = gh(`${repo}/actions/runs`, {
    branch: "main",
    event: "push",
    created: `>=${since}`,
    per_page: 100,
  });
  const main = runs.map((run) => ({
    sha: run.head_sha,
    title: run.display_title,
    workflow: run.name,
    conclusion: run.conclusion,
    createdAt: run.created_at,
    jobs: run.conclusion === "failure" ? failedJobs(repo, run.id) : [],
  }));
  return { since, merged, decisions, main, newest: newestRuns(repo) };
}

// why: a path-filtered workflow may have run hundreds of pushes ago, so each active workflow is
// read on its own, newest first, until a run finished; one with no push run on main is left out.
function newestRuns(repo) {
  const workflows = gh(`${repo}/actions/workflows`, { per_page: 100 });
  return workflows
    .filter((workflow) => workflow.state === "active")
    .map((workflow) => newestFinished(repo, workflow))
    .filter((run) => run !== null);
}

const NEWEST_PAGES = 3;
const NEWEST_PAGE = 20;

function newestFinished(repo, workflow) {
  for (let page = 1; page <= NEWEST_PAGES; page++) {
    const runs = api(`${repo}/actions/workflows/${workflow.id}/runs`, {
      branch: "main",
      event: "push",
      status: "completed",
      per_page: NEWEST_PAGE,
      page,
    }).workflow_runs;
    if (page === 1 && runs.length === 0) return null;
    const run = runs.find(finished);
    if (run !== undefined) return runRow(run);
    if (runs.length < NEWEST_PAGE) break;
  }
  return { workflow: workflow.name, conclusion: null, createdAt: "", sha: "", title: "", jobs: [] };
}

const runRow = (run) => ({
  sha: run.head_sha,
  title: run.display_title,
  workflow: run.name,
  conclusion: run.conclusion,
  createdAt: run.created_at,
  jobs: [],
});

function api(path, fields) {
  const args = Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
  const out = execFileSync("gh", ["api", "-X", "GET", path, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function failedJobs(repo, run) {
  return gh(`${repo}/actions/runs/${run}/jobs`, { per_page: 100 })
    .filter((job) => job.conclusion === "failure" && !SUMMARY_JOBS.test(job.name))
    .map((job) => job.name);
}

function pendingDecisions(repo, issue) {
  const inBody = marks(issue.body);
  if (inBody > 0) return inBody;
  const comments = gh(`${repo}/issues/${issue.number}/comments`, { per_page: 100 });
  return comments.reduce((sum, c) => sum + marks(c.body), 0);
}

// why: only a claimed issue quiet for the threshold is read, and its events only when a handoff
// could be newer than the claim; an open PR's own time needs no read.
function claim(repo, issue, now) {
  const quiet = now.getTime() - time(issue.updated_at) >= STALLED_HOURS * HOUR_MS;
  if (issue.state !== "open" || issue.assignees.length === 0 || !quiet) return {};
  const comments =
    issue.comments > 0 ? gh(`${repo}/issues/${issue.number}/comments`, { per_page: 100 }) : [];
  const handoffAt = comments.findLast((c) => HANDOFF.test(c.body ?? ""))?.created_at ?? null;
  if (handoffAt === null) return { handoffAt, claimedAt: null };
  const events = gh(`${repo}/issues/${issue.number}/events`, { per_page: 100 });
  return {
    handoffAt,
    claimedAt: events.findLast((e) => e.event === "assigned")?.created_at ?? null,
  };
}

// why: only a `bug:new` with comments and a blocked issue are read, or every run would read the
// comments of every open issue.
function reports(repo, issue, labels) {
  const bug = labels.includes("bug:new") && issue.comments > 0;
  if (!bug && !labels.some((l) => l.endsWith(":blocked"))) return { triaged: false };
  const bodies = gh(`${repo}/issues/${issue.number}/comments`, { per_page: 100 }).map(
    (c) => c.body ?? "",
  );
  // why: a re-triage report opens with "Supersedes the report above."; fastTrackFacts knows both.
  const report = bodies.findLast((body) => fastTrackFacts(body) !== null) ?? null;
  const handoff = bodies.findLast((body) => HANDOFF.test(body)) ?? null;
  return { triaged: bug && report !== null, report, handoff };
}

function runnable(feature) {
  let out;
  try {
    out = execFileSync(
      "node",
      [fileURLToPath(new URL("runnable.mjs", import.meta.url)), String(feature)],
      {
        encoding: "utf8",
      },
    );
  } catch (error) {
    // why: runnable.mjs exits 1 on a bad Depends on and still prints its `runnable:` line.
    out = String(error.stdout ?? "");
  }
  const line = /^runnable: (.*)$/m.exec(out)?.[1] ?? "none";
  return [feature, [...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))];
}

function defaultState() {
  const dir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return join(dir, "inbox-state.json");
}

function main() {
  const { values: options } = parseArgs({
    options: {
      save: { type: "boolean", default: false },
      digest: { type: "boolean", default: false },
      since: { type: "string" },
      state: { type: "string" },
      input: { type: "string" },
    },
  });
  const state = options.state ?? defaultState();
  const saved = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : {};
  const now = new Date();
  const since = options.since ?? saved.digestAt ?? new Date(now.getTime() - DAY_MS).toISOString();
  const world =
    options.input === undefined
      ? fetchWorld(now, options.digest ? since : null)
      : JSON.parse(readFileSync(options.input, "utf8"));
  const items = inboxItems(world);
  const report = inboxReport(items, saved.keys ?? null);
  if (options.digest) console.log(`${digestReport(world, items)}\n`);
  console.log(report.text);
  if (!options.save) return;
  const digestAt = options.digest ? world.now : saved.digestAt;
  writeFileSync(state, `${JSON.stringify({ savedAt: world.now, keys: report.keys, digestAt })}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
