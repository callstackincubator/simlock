#!/usr/bin/env node
// `node .agents/scripts/red-main.mjs [--dry-run]`: what happens when a push run on `main` fails,
// so a wrong merge does not sit there until someone looks. The T3 task that fires on a failed
// workflow run on `main` runs it; it reads the state of `main` now, so a second call does no harm.
//
// It sorts the failures with `ci-triage.mjs --branch main` and prints one line per failed run,
// `red-main: run <id> <what it did>`, or `red-main: main is green`:
//
//   no failure is `reach`, and    reruns the failed jobs
//   it is the run's first try
//   only `flaky` tests failed,    left to the tests' `flaky-test` issues
//   on a second try
//   anything else: a `reach`, or  opens a `bug:new` issue titled `main is red: <first failure>`
//   an `unknown` on a second try  that names the last green commit, every commit pushed since
//                                 and each failure with its class. An open issue with that title
//                                 start, that green commit and one of the failures is the same
//                                 breakage: nothing is filed twice
//   ... and one commit was pushed since the green run, it merged a `bug/<n>` PR whose bug
//   carries `fast-track`, and a failure is `reach`
//                                 also asks GitHub for the revert of that PR, as a ready PR
//                                 that names the bug. Nothing here merges it: the maintainer does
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

const runs = failedRuns();
if (runs.length === 0) console.log("red-main: main is green");
for (const r of runs) console.log(`red-main: run ${r.id} ${react(r)}`);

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
  const broken = r.tests.filter((t) => t.cls !== "flaky");
  const attempt = api("GET", `actions/runs/${r.id}`).run_attempt;
  if (attempt === 1 && !broken.some((t) => t.cls === "reach")) return rerun(r, broken);
  if (broken.length === 0) {
    return `failed on flaky tests only, again (attempt ${attempt}); left to their flaky-test issues`;
  }
  return file(r, broken);
}

function file(r, broken) {
  const known = openIssues().find(
    (i) =>
      i.title.startsWith(TITLE) &&
      (i.body ?? "").includes(r.base) &&
      broken.some((t) => i.body.includes(`\`${t.test}\``)),
  );
  if (known !== undefined) return `is #${known.number}, still open; nothing filed`;
  const commits = api("GET", `compare/${r.base}...${r.head}`).commits.map((c) => ({
    sha: c.sha,
    subject: c.commit.message.split("\n")[0],
  }));
  const guilty = fastTrackMerge(r, commits, broken);
  const named = `naming ${commits.map((c) => short(c.sha)).join(", ")}`;
  if (dryRun) {
    return `would file "${title(broken)}" ${named}${guilty === null ? "" : `, and would prepare a revert of #${guilty.number}`}`;
  }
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
  return `filed #${bug} ${named}${guilty === null ? "" : revert(r, guilty, bug)}`;
}

// why: a failure the pushed diff does not reach is far more often a test that fails now and
// then than a break, and a second try tells the two apart for the price of one job.
function rerun(r, broken) {
  if (!dryRun) run("gh", ["run", "rerun", r.id, "--failed", "-R", nwo]);
  return `${dryRun ? "would rerun" : "reran"} its failed jobs: what was pushed reaches no failed test (${r.tests.length - broken.length} flaky, ${broken.length} unknown)`;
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
function fastTrackMerge(r, commits, broken) {
  if (commits.length !== 1 || !broken.some((t) => t.cls === "reach")) return null;
  const merged = api("GET", `commits/${r.head}/pulls`).find(
    (p) => p.merged_at !== null && /^bug\/\d+$/.test(p.head.ref),
  );
  if (merged === undefined) return null;
  const labels = api("GET", `issues/${merged.head.ref.slice(4)}`).labels;
  return labels.some((l) => (typeof l === "string" ? l : l.name) === "fast-track") ? merged : null;
}

function revert(r, merged, bug) {
  const text = [
    `Reverts #${merged.number} (${short(r.head)}): CI run ${r.id} on \`main\` failed right after it, in a test its diff reaches. Bug: #${bug}.`,
    "",
    `Prepared by \`red-main.mjs\`. The maintainer merges it, or closes it once #${bug} has a fix; a merge reopens #${merged.head.ref.slice(4)}.`,
    "",
    FOOTER,
  ].join("\n");
  try {
    const made = run("gh", [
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
    ]);
    return `; the revert of #${merged.number} is ready as #${made.trim()}, for the maintainer to merge`;
  } catch (error) {
    const said = String(error.stderr ?? error.message)
      .trim()
      .split("\n")[0];
    return `; the revert of #${merged.number} could not be prepared (${said}): revert it by hand`;
  }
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
