#!/usr/bin/env node
// `node .agents/scripts/red-main.mjs [--dry-run]`: what happens when a push run on `main` fails,
// so a wrong merge does not sit there until someone looks. The T3 task that fires on a failed
// workflow run on `main` runs it; it reads the state of `main` now, so a second call does no harm.
//
// It sorts the failures with `ci-triage.mjs --branch main` and prints one line per failed run,
// `red-main: run <id> <what it did>`, or `red-main: main is green`:
//
//   the run's first try           reruns the failed jobs, whatever failed
//   a later try, and no test      files nothing: what failed did not fail twice, or has an open
//   failed in both tries outside  `flaky-test` issue (for a failed job whose log names no test,
//   a `flaky-test` issue          the job failed in both)
//   a later try, and such a test  opens a `bug:new` issue titled `main is red: <first such test>`
//                                 that names the last green commit, every commit pushed since
//                                 and each failure with its class. An open issue with that title
//                                 start, that green commit and one of those tests is the same
//                                 breakage: nothing is filed twice
//   ... and one commit was pushed since the green run, it merged a PR that closes an issue
//   carrying `fast-track` (its `bug/<n>` branch, or a `Closes #<n>` in its body), and one of
//   those tests is `reach`
//                                 also asks GitHub for the revert of that PR, as a ready PR
//                                 that names the bug, then reopens the fast-track bug as
//                                 `bug:blocked`, or a fast-track request with that label
//                                 removed, with one comment, so no sweep builds it again
//                                 while the revert waits. Nothing here merges it: the
//                                 maintainer does. A comment on the filed bug records the
//                                 revert PR, the requests among the issues and each issue
//                                 reopened; a later run goes on only from that record, so it
//                                 finishes what a failure left and never redoes what the
//                                 maintainer undid
//
// `--dry-run` prints the same lines with `would` and changes nothing. While agents are paused
// (paused.mjs) it does nothing. Runs on the maintainer's machine only: the revert is a GraphQL
// call. The repo is GH_REPO, else the origin remote's owner/name.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { repository } from "./cli-args.mjs";
import { stopWhenPaused } from "./paused.mjs";

const TITLE = "main is red: ";
const MARK = /<!-- red-main revert-of=(\d+) pr=(\d+) reopened=([\d,]*)(?: requests=([\d,]+))? -->/;
let me = null;
const CLOSES = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s+#(\d+)/gi;
const FOOTER = "*Written by an agent.*";
const REVERT =
  "mutation($id: ID!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, body: $body, draft: false }) { revertPullRequest { number } } }";

const dryRun = process.argv.includes("--dry-run");
const nwo = repository();
stopWhenPaused(nwo, "red-main:");
const run = (cmd, args) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const api = (method, at, ...extra) =>
  JSON.parse(run("gh", ["api", "-X", method, `repos/${nwo}/${at}`, ...extra]));
const short = (sha) => sha.slice(0, 9);
// why: GitHub's stored logs spell the escape byte as the two characters `^[`.
const ANSI = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, "g");

const runs = failedRuns();
if (runs.length === 0) console.log("red-main: main is green");
let stopped = false;
for (const r of runs) {
  // why: the triage reads logs for minutes; a pause set meanwhile stops the writes after it.
  stopWhenPaused(nwo, "red-main:");
  try {
    console.log(`red-main: run ${r.id} ${react(r)}`);
  } catch (error) {
    stopped = true;
    console.log(`red-main: run ${r.id} stopped: ${firstLine(error)}; run red-main again`);
  }
}
if (stopped) process.exit(1);

function firstLine(error) {
  return String(error.stderr || error.message)
    .trim()
    .split("\n")[0];
}

function failedRuns() {
  const triage = join(dirname(fileURLToPath(import.meta.url)), "ci-triage.mjs");
  const failed = new Map();
  let last = null;
  for (const line of run("node", [triage, "--branch", "main"]).split("\n")) {
    const range = /^range (\w+)\.\.(\w+) \(.+ run (\d+)\)$/.exec(line);
    const sorted = /^(flaky|reach|unknown) (.+) \(.+ run (\d+)\)$/.exec(line);
    if (range !== null)
      failed.set(range[3], { id: range[3], base: range[1], head: range[2], tests: [] });
    else if (sorted !== null) {
      last = { cls: sorted[1], test: sorted[2], log: [] };
      failed.get(sorted[3]).tests.push(last);
    } else if (/^\s+\S/.test(line) && last !== null) last.log.push(line.trim());
  }
  return [...failed.values()];
}

function react(r) {
  const attempt = api("GET", `actions/runs/${r.id}`).run_attempt;
  if (attempt === 1) return rerun(r);
  const before = failedBefore(r.id, attempt);
  const broken = r.tests.filter(
    (t) => t.cls !== "flaky" && before.has(t.test.replace(/ \(log unavailable: .*\)$/, "")),
  );
  if (broken.length === 0) {
    return `failed again (attempt ${attempt}), but no test failed in both tries outside a flaky-test issue; nothing filed`;
  }
  return file(r, broken);
}

// why: the failed jobs (as `job <name>`, the way ci-failures.mjs names a job whose log names no
// test) and the failed tests of the try before, to match against this try's.
function failedBefore(id, attempt) {
  const jobs = api("GET", `actions/runs/${id}/attempts/${attempt - 1}/jobs`, "-f", "per_page=100");
  const failed = jobs.jobs.filter((j) => j.conclusion === "failure").map((j) => `job ${j.name}`);
  const log = run("gh", [
    "run",
    "view",
    id,
    "--attempt",
    String(attempt - 1),
    "--log-failed",
    "-R",
    nwo,
  ]);
  const tests = new Set(failed);
  for (const line of log.split("\n")) {
    const plain = line.replace(ANSI, "");
    if (!/ FAIL |\) \[[a-z]+\] › /.test(plain)) continue;
    const test = /(?:e2e|src|ui)\/[\w./-]+\.(?:test|spec)\.tsx?.*/.exec(plain);
    if (test !== null) tests.add(test[0].trim());
  }
  return tests;
}

function file(r, broken) {
  const known = openIssues().find(
    (i) =>
      i.title.startsWith(TITLE) &&
      (i.body ?? "").includes(r.base) &&
      broken.some((t) => i.body.includes(`\`${t.test}\``)),
  );
  const commits = api("GET", `compare/${r.base}...${r.head}`).commits.map((c) => ({
    sha: c.sha,
    subject: c.commit.message.split("\n")[0],
  }));
  const guilty = fastTrackMerge(r, commits, broken, known?.number);
  const named = `naming ${commits.map((c) => short(c.sha)).join(", ")}`;
  const still = known === undefined ? null : `is #${known.number}, still open; nothing filed`;
  if (dryRun) {
    const undoes =
      guilty === null
        ? ""
        : `, and would prepare a revert of #${guilty.number} and reopen ${guilty.tracked.map((n) => `#${n}`).join(", ")} ${guilty.held}`;
    return `${still ?? `would file "${title(broken)}" ${named}`}${undoes}`;
  }
  // why: a run that filed the bug and then failed a later step finds the bug open, and goes on
  // with the steps after it.
  if (known !== undefined) return `${still}${guilty === null ? "" : undo(r, guilty, known.number)}`;
  const bug = api(
    "POST",
    "issues",
    "-f",
    `title=${title(broken)}`,
    "-f",
    `body=${body(r, commits)}`,
    "-f",
    "labels[]=bug:new",
  ).number;
  return `filed #${bug} ${named}${guilty === null ? "" : undo(r, guilty, bug)}`;
}

// why: in the four weeks to 2026-11-29, 4 of the 6 failures the push reached were followed by a
// green run; a second try tells a break from a flake for the price of the failed jobs.
function rerun(r) {
  if (!dryRun) run("gh", ["run", "rerun", r.id, "--failed", "-R", nwo]);
  return `${dryRun ? "would rerun" : "reran"} its failed jobs: a first try is always tried again (${r.tests.length} failed)`;
}

function openIssues() {
  const all = [];
  for (let page = 1; all.length === (page - 1) * 100; page++) {
    all.push(
      ...api("GET", "issues", "-f", "state=open", "-f", "per_page=100", "-f", `page=${page}`),
    );
  }
  return all.filter((i) => i.pull_request === undefined);
}

// why: a revert is prepared only where the facts point at one merge nobody read: a single commit
// since green, a test its diff reaches, and a bug the fast track sent to main.
function fastTrackMerge(r, commits, broken, bug) {
  if (commits.length !== 1 || !broken.some((t) => t.cls === "reach")) return null;
  const merged = api("GET", `commits/${r.head}/pulls`).find((p) => p.merged_at !== null);
  if (merged === undefined) return null;
  const earlier = bug === undefined ? null : progress(bug, merged.number);
  const kinds = closedBy(merged).map((n) => [n, kind(n, earlier?.requests ?? [])]);
  const tracked = kinds.filter(([, k]) => k !== null).map(([n]) => n);
  const requests = kinds.filter(([, k]) => k === "request").map(([n]) => n);
  if (tracked.length === 0) return null;
  return { ...merged, tracked, requests, earlier, held: held(tracked.length, requests.length) };
}

function closedBy(merged) {
  const branch = /^bug\/(\d+)$/.exec(merged.head.ref)?.slice(1) ?? [];
  return [...new Set([...branch, ...[...(merged.body ?? "").matchAll(CLOSES)].map((m) => m[1])])];
}

// why: reopening a request removes its `fast-track`, so a later run knows that request only
// from the record an earlier run left, written before anything was reopened.
function kind(n, recorded) {
  if (recorded.includes(n)) return "request";
  const labels = api("GET", `issues/${n}`).labels.map((l) => (typeof l === "string" ? l : l.name));
  if (!labels.includes("fast-track")) return null;
  return labels.includes("request:new") ? "request" : "bug";
}

// why: a request has no blocked label; with `fast-track` gone no unattended run builds it again.
function held(all, requests) {
  if (requests === 0) return "as bug:blocked";
  return requests === all ? "off the fast track" : "as bug:blocked, a request off the fast track";
}

function undo(r, merged, bug) {
  let state = merged.earlier;
  if (state === null) {
    let pr;
    try {
      pr = revertPr(r, merged, bug);
    } catch (error) {
      return `; the revert of #${merged.number} could not be prepared (${firstLine(error)}): run red-main again, or revert it by hand`;
    }
    state = { id: null, pr, reopened: [] };
  }
  const ready = `; the revert of #${merged.number} is ready as #${state.pr}, for the maintainer to merge`;
  const left = merged.tracked.filter((n) => !state.reopened.includes(n));
  if (state.id !== null && left.length === 0) {
    return `; an earlier run prepared the revert of #${merged.number} as #${state.pr} and reopened ${state.reopened.map((n) => `#${n}`).join(", ")}; nothing left`;
  }
  const failed = [];
  try {
    if (state.id === null) record(bug, merged, state);
    for (const n of left) {
      try {
        reopen(n, r, merged, state.pr);
      } catch (error) {
        failed.push(`#${n} (${firstLine(error)})`);
        continue;
      }
      state.reopened.push(n);
      // why: a failed record leaves this bug to the next run, whose reopen finds its own comment.
      record(bug, merged, state);
    }
  } catch (error) {
    return `${ready}; recording it on #${bug} failed (${firstLine(error)}): run red-main again`;
  }
  if (failed.length > 0) {
    return `${ready}; reopening ${failed.join(", ")} ${merged.held} failed: run red-main again, or do it by hand`;
  }
  return `${ready}; ${merged.tracked.map((n) => `#${n}`).join(", ")} reopened ${merged.held}`;
}

// why: what an earlier run did, as it recorded it on the filed bug in a comment of its own
// account; re-reading the revert PR or the bugs would redo what the maintainer undid.
function progress(bug, of) {
  me ??= run("gh", ["api", "user", "-q", ".login"]).trim();
  const comments = api("GET", `issues/${bug}/comments`, "-f", "per_page=100");
  for (const c of comments.toReversed()) {
    const m = MARK.exec(c.body ?? "");
    if (m === null || c.user?.login !== me || m[1] !== String(of)) continue;
    return {
      id: c.id,
      pr: m[2],
      reopened: m[3] === "" ? [] : m[3].split(","),
      requests: m[4]?.split(",") ?? [],
    };
  }
  return null;
}

function record(bug, merged, state) {
  const reopened = state.reopened.map((n) => `#${n}`).join(", ") || "none yet";
  const requests = merged.requests.length === 0 ? "" : ` requests=${merged.requests.join(",")}`;
  const text = `red-main: the revert of #${merged.number} is #${state.pr}, for the maintainer to merge. Reopened ${merged.held.replace("bug:blocked", "`bug:blocked`")}: ${reopened}.\n\n<!-- red-main revert-of=${merged.number} pr=${state.pr} reopened=${state.reopened.join(",")}${requests} -->\n\n${FOOTER}`;
  if (state.id === null) {
    state.id = api("POST", `issues/${bug}/comments`, "-f", `body=${text}`).id;
  } else api("PATCH", `issues/comments/${state.id}`, "-f", `body=${text}`);
}

// why: a run that made the revert PR and then failed to record it finds that PR by its first line.
function revertPr(r, merged, bug) {
  const first = `Reverts #${merged.number} (`;
  for (let page = 1; ; page++) {
    const open = api(
      "GET",
      "pulls",
      "-f",
      "state=open",
      "-f",
      "per_page=100",
      "-f",
      `page=${page}`,
    );
    const made = open.find((p) => (p.body ?? "").startsWith(first));
    if (made !== undefined) return made.number;
    if (open.length < 100) break;
  }
  const text = [
    `${first}${short(r.head)}): CI run ${r.id} on \`main\` failed right after it, in a test its diff reaches. Bug: #${bug}.`,
    "",
    `Prepared by \`red-main.mjs\` for the fix of ${merged.tracked.map((n) => `#${n}`).join(", ")}. The maintainer merges it, or closes it once #${bug} has a fix.`,
    "",
    FOOTER,
  ].join("\n");
  return run("gh", [
    "api",
    "graphql",
    "-f",
    `query=${REVERT}`,
    "-f",
    `id=${merged.node_id}`,
    "-f",
    `body=${text}`,
    "--jq",
    ".data.revertPullRequest.revertPullRequest.number",
  ]).trim();
}

// why: each step runs only when an earlier run did not finish it, so a rerun completes a reopen
// and never comments twice.
function reopen(n, r, merged, pr) {
  const issue = api("GET", `issues/${n}`);
  if (issue.state !== "open") api("PATCH", `issues/${n}`, "-f", "state=open");
  const labels = issue.labels.map((l) => (typeof l === "string" ? l : l.name));
  const request = merged.requests.includes(n);
  if (request) {
    if (labels.includes("fast-track")) api("DELETE", `issues/${n}/labels/fast-track`);
  } else if (!labels.includes("bug:blocked")) {
    api("POST", `issues/${n}/labels`, "-f", "labels[]=bug:blocked");
  }
  const said = `Reopened: CI run ${r.id} on \`main\` failed right after its fix #${merged.number} merged.`;
  const comments = api("GET", `issues/${n}/comments`, "-f", "per_page=100");
  if (comments.some((c) => (c.body ?? "").startsWith(said))) return;
  const waits = request
    ? "this request is off the fast track and waits for the maintainer."
    : "this bug stays `bug:blocked` until the maintainer merges or closes it.";
  const text = `${said} The revert is #${pr}; ${waits}\n\n${FOOTER}`;
  api("POST", `issues/${n}/comments`, "-f", `body=${text}`);
}

function title(broken) {
  const first = broken.find((t) => t.cls === "reach") ?? broken[0];
  return `${TITLE}${first.test}`.slice(0, 120);
}

function body(r, commits) {
  return [
    `CI run ${r.id} failed on \`main\` at ${r.head}. The last green run was at ${r.base}.`,
    "",
    "Pushed since:",
    "",
    ...commits.map((c) => `- ${short(c.sha)} ${c.subject}`),
    "",
    "Failed, as `ci-triage.mjs --branch main` sorted it (`reach`: the pushed diff touches the test or its directory):",
    "",
    ...r.tests.flatMap((t) => [
      `- ${t.cls} \`${t.test}\``,
      ...(t.log.length === 0 ? [] : ["  ```", ...t.log.map((l) => `  ${l}`), "  ```"]),
    ]),
    "",
    FOOTER,
  ].join("\n");
}
