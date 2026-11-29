#!/usr/bin/env node
// `node .agents/scripts/ci-flake.mjs [--days 28] [--end <iso>] [--file] [--input <f.json>]
// [--dump <f.json>]`: how often the CI workflow fails on `main`, and which tests do it, so the
// flake rate is a number someone reads every week. It prints:
//
//   CI on main pushes, <from> to <to>: <f> of <n> finished runs failed (<p>%)
//   one line per job, worst first: `<job> <f>/<n> <p>%`. The shards of a job count as one job,
//     which failed in a run when any shard did. Quality and Console only sum up other jobs and
//     are left out.
//   Reruns that passed: <r> runs, and the jobs that failed before the rerun, on any branch
//   Failed jobs whose log names no test: how many, by job (an install step, Fallow, a log GitHub
//     refused); their tests are missing from the next list
//   Top failing tests: `<k> <file> > <title>`, <k> the runs it failed in: a failed `main` push,
//     or any run whose rerun passed
//   Would file: one line per `flaky-test` issue it would open
//
// A test file gets an issue when its tests failed in two or more of those runs, one of them in
// the window's last 7 days, and no open `flaky-test` issue names the file (by base name, as
// ci-triage.mjs matches). A run from before a closed `flaky-test` issue that names the file
// was closed does not count: that flake was fixed. At most 8 `flaky-test` issues are open at
// once: it opens only as many as fit, the most failures in the last 7 days first. Without
// `--file` it opens nothing. A new issue carries `bug:new` and `flaky-test`.
//
// A run counts by its last attempt. GitHub is read through `gh api`: the workflow's runs of the
// window, the jobs of each finished `main` push and of each rerun, and the log of each failed
// job. `--dump` writes what was read; `--input` reads that file instead: { from, to, runs: [{
// id, sha, event, branch, conclusion, attempt, createdAt, jobs: [{ id, name, conclusion }],
// earlier: [the same, for the attempts before the last] }], tests: { "<job id>": ["<file> >
// <title>"] }, flaky: [{ number, title, body, closedAt }] } (`closedAt` null while open). The
// repo is GH_REPO, else the origin remote.
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { repository } from "./cli-args.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_CAP = 8;
const MIN_RUNS = 2;
const RECENT_DAYS = 7;
const TOP = 10;
const PARALLEL = 8;
const SUMMARY_JOBS = /^(Quality|Console)$/;
// why: GitHub's stored logs spell the escape byte as the two characters `^[`.
const ANSI = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, "g");
const TEST_LINE = / FAIL |\) \[[a-z]+\] › /;
const TEST_NAME = /(?:e2e|src|ui|packages)\/[\w./-]+\.(?:test|spec)\.tsx?.*/;

const group = (job) => job.replace(/ \(\d+\/\d+\)$/, "");
const finished = (run) => run.conclusion === "success" || run.conclusion === "failure";
const onMain = (run) => run.event === "push" && run.branch === "main";
const percent = (part, all) => (all === 0 ? "0.0" : ((100 * part) / all).toFixed(1));
// why: Playwright names a test `<file>:<line>:<column> › <title>`.
const fileOf = (test) => test.split(" ")[0].replace(/:\d+:\d+$/, "");
const baseName = (file) => file.split("/").pop();

export function testsIn(log) {
  const tests = new Set();
  for (const line of log.split("\n")) {
    const plain = line.replace(ANSI, "");
    if (!TEST_LINE.test(plain)) continue;
    const test = TEST_NAME.exec(plain);
    if (test !== null) tests.add(test[0].trim());
  }
  return [...tests];
}

function failedGroups(jobs) {
  const failed = jobs.filter((j) => j.conclusion === "failure" && !SUMMARY_JOBS.test(j.name));
  return new Set(failed.map((j) => group(j.name)));
}

function jobRates(runs) {
  const rates = new Map();
  for (const run of runs) {
    const ran = run.jobs.filter((j) => finished(j) && !SUMMARY_JOBS.test(j.name));
    const failed = failedGroups(run.jobs);
    for (const name of new Set(ran.map((j) => group(j.name)))) {
      const rate = rates.get(name) ?? { name, failed: 0, ran: 0 };
      rate.ran += 1;
      if (failed.has(name)) rate.failed += 1;
      rates.set(name, rate);
    }
  }
  return [...rates.values()].sort((a, b) => b.failed / b.ran - a.failed / a.ran || b.ran - a.ran);
}

// why: a job that failed and then passed on the same commit is the one proof of a flake that
// needs no reading.
function rerunPasses(runs) {
  const passes = [];
  for (const run of runs) {
    if (run.attempt < 2 || run.conclusion !== "success") continue;
    const jobs = (run.earlier ?? []).filter(
      (j) => j.conclusion === "failure" && !SUMMARY_JOBS.test(j.name),
    );
    if (jobs.length > 0) passes.push({ run, jobs });
  }
  return passes;
}

function failingTests(mainRuns, passes, tests) {
  const seen = new Map();
  const note = (run, job) => {
    for (const test of tests[job.id] ?? []) {
      const entry = seen.get(test) ?? { test, runs: new Map() };
      const at = run.createdAt;
      entry.runs.set(run.id, { id: run.id, sha: run.sha.slice(0, 7), job: job.name, at });
      seen.set(test, entry);
    }
  };
  for (const run of mainRuns.filter((r) => r.conclusion === "failure")) {
    for (const job of run.jobs.filter((j) => j.conclusion === "failure")) note(run, job);
  }
  for (const { run, jobs } of passes) for (const job of jobs) note(run, job);
  return [...seen.values()]
    .map((e) => ({ test: e.test, runs: [...e.runs.values()] }))
    .sort((a, b) => b.runs.length - a.runs.length || a.test.localeCompare(b.test));
}

function candidates(failing, flaky, to) {
  const recentFrom = new Date(Date.parse(to) - RECENT_DAYS * DAY_MS).toISOString();
  const files = new Map();
  for (const entry of failing) {
    const file = fileOf(entry.test);
    files.set(file, [...(files.get(file) ?? []), entry]);
  }
  return [...files]
    .map(([file, entries]) => candidate(file, entries, flaky))
    .filter((c) => c !== null && c.runs.length >= MIN_RUNS)
    .map((c) => ({ ...c, recent: c.runs.filter((run) => run.at >= recentFrom).length }))
    .filter((c) => c.recent > 0)
    .sort(
      (a, b) =>
        b.recent - a.recent || b.runs.length - a.runs.length || a.file.localeCompare(b.file),
    );
}

function candidate(file, entries, flaky) {
  const named = flaky.filter((i) => `${i.title}\n${i.body ?? ""}`.includes(baseName(file)));
  if (named.some(isOpen)) return null;
  const fixedAt =
    named
      .map((i) => i.closedAt)
      .sort()
      .at(-1) ?? "";
  const runs = new Map();
  const tests = [];
  for (const entry of entries) {
    const after = entry.runs.filter((run) => run.at > fixedAt);
    if (after.length > 0) tests.push(entry.test);
    for (const run of after) runs.set(run.id, run);
  }
  return { file, tests, runs: [...runs.values()] };
}

const isOpen = (issue) => issue.closedAt === null || issue.closedAt === undefined;

export function flakeReport(world) {
  const main = world.runs.filter((r) => onMain(r) && finished(r));
  const failed = main.filter((r) => r.conclusion === "failure");
  const passes = rerunPasses(world.runs);
  const failing = failingTests(main, passes, world.tests ?? {});
  const all = candidates(failing, world.flaky, world.to);
  const open = world.flaky.filter(isOpen).length;
  const room = Math.max(0, OPEN_CAP - open);
  return {
    from: world.from,
    to: world.to,
    runs: main.length,
    failed: failed.length,
    jobs: jobRates(main),
    passes,
    failing,
    unnamed: unnamedJobs(main, passes, world.tests ?? {}),
    open,
    toFile: all.slice(0, room),
    overCap: all.slice(room),
  };
}

// why: vitest names a test `<file> > <title>`, Playwright `<file>:<line>:<column> › <title>`.
const titleOf = (test) => test.slice(test.indexOf(" ") + 1).replace(/^[>›]\s*/, "");

function unnamedJobs(main, passes, tests) {
  const jobs = [
    ...main.filter((r) => r.conclusion === "failure").flatMap((r) => failedJobs(r.jobs)),
    ...passes.flatMap((pass) => pass.jobs),
  ];
  const byJob = new Map();
  for (const job of jobs.filter((j) => (tests[j.id] ?? []).length === 0)) {
    byJob.set(group(job.name), (byJob.get(group(job.name)) ?? 0) + 1);
  }
  return [...byJob].sort((a, b) => b[1] - a[1]);
}

export function issueFor(candidate, report) {
  const titles = candidate.tests.filter((t) => t.includes(" ")).map(titleOf);
  const jobs = [...new Set(candidate.runs.map((r) => group(r.job)))].join(", ");
  const runs = candidate.runs.map((r) => `- CI run ${r.id} at ${r.sha}, job \`${r.job}\``);
  const title = `flaky: ${baseName(candidate.file)} failed in ${candidate.runs.length} CI runs (${jobs})`;
  const body = [
    "### What happened",
    "",
    `\`${candidate.file}\` failed in ${candidate.runs.length} CI runs between ${report.from.slice(0, 10)} and ${report.to.slice(0, 10)}: a failed push to \`main\`, or a run whose rerun passed on the same commit.`,
    "",
    ...(titles.length > 0 ? ["Tests:", "", ...titles.map((t) => `- ${t}`), ""] : []),
    "Runs:",
    "",
    ...runs,
    "",
    "### What you expected",
    "",
    "The test passes on every run.",
    "",
    "### How to reproduce",
    "",
    "Not reproduced locally. The failure lines are in each run's log: `gh run view <run> --log-failed`.",
    "",
    "### Environment",
    "",
    `CI, ${jobs}. Found by \`.agents/scripts/ci-flake.mjs\`.`,
    "",
    "*Written by an agent.*",
    "",
  ].join("\n");
  return { title, body };
}

export function reportText(report, filed) {
  const lines = [
    `CI on main pushes, ${report.from.slice(0, 10)} to ${report.to.slice(0, 10)}: ${report.runs === 0 ? "no finished run" : `${report.failed} of ${report.runs} finished runs failed (${percent(report.failed, report.runs)}%)`}`,
  ];
  for (const job of report.jobs) {
    lines.push(`  ${job.name} ${job.failed}/${job.ran} ${percent(job.failed, job.ran)}%`);
  }
  const byJob = new Map();
  for (const pass of report.passes) {
    for (const name of new Set(pass.jobs.map((j) => group(j.name)))) {
      byJob.set(name, (byJob.get(name) ?? 0) + 1);
    }
  }
  const jobs = [...byJob].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`);
  lines.push(
    `Reruns that passed: ${report.passes.length} runs${jobs.length > 0 ? ` (${jobs.join(", ")})` : ""}`,
  );
  const unnamed = report.unnamed.reduce((sum, [, n]) => sum + n, 0);
  const named = report.unnamed.map(([name, n]) => `${name} ${n}`).join(", ");
  lines.push(
    `Failed jobs whose log names no test: ${unnamed === 0 ? "none" : `${unnamed} (${named})`}`,
  );
  lines.push(`Top failing tests: ${report.failing.length === 0 ? "none" : ""}`.trimEnd());
  for (const entry of report.failing.slice(0, TOP)) {
    lines.push(`  ${entry.runs.length} ${entry.test}`);
  }
  lines.push(...filingLines(report, filed));
  return lines.join("\n");
}

function filingLines(report, filed) {
  const head = filed === null ? "Would file" : "Filed";
  const lines = [
    `${head}: ${report.toFile.length} (${report.open} flaky-test issues open, at most ${OPEN_CAP})`,
  ];
  report.toFile.forEach((candidate, at) => {
    const number = filed === null ? "" : `#${filed[at]} `;
    lines.push(`  ${number}${issueFor(candidate, report).title}`);
  });
  if (report.overCap.length > 0) {
    lines.push(
      `Over the cap, not filed: ${report.overCap.map((c) => `${c.file} (${c.runs.length})`).join(", ")}; close a flaky-test issue first`,
    );
  }
  return lines;
}

const GH = { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 };
const gh = promisify(execFile);

// why: a window is some 500 reads, and one at a time they take half an hour.
async function each(items, work) {
  const queue = [...items];
  const next = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: PARALLEL }, next));
}

async function pages(path, fields) {
  const args = Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
  const { stdout } = await gh(
    "gh",
    ["api", "-X", "GET", "--paginate", "--slurp", path, ...args],
    GH,
  );
  return JSON.parse(stdout);
}

async function jobsOf(repo, id, attempt) {
  const path =
    attempt === null
      ? `${repo}/actions/runs/${id}/jobs`
      : `${repo}/actions/runs/${id}/attempts/${attempt}/jobs`;
  const found = await pages(path, { per_page: 100 });
  return found
    .flatMap((page) => page.jobs)
    .map((j) => ({ id: j.id, name: j.name, conclusion: j.conclusion }));
}

async function logOf(repo, job) {
  try {
    // why: gh refuses to print a log's colour codes unless told to.
    const args = ["api", "--allow-escape-sequences", `${repo}/actions/jobs/${job}/logs`];
    return (await gh("gh", args, GH)).stdout;
  } catch {
    return "";
  }
}

// why: GitHub lists at most 1,000 runs for one query, so the window is read a day at a time.
async function listRuns(repo, from, to) {
  const days = [];
  for (let day = Date.parse(from.slice(0, 10)); day < Date.parse(to); day += DAY_MS) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  const runs = [];
  await each(days, async (created) => {
    const found = await pages(`${repo}/actions/workflows/ci.yml/runs`, { created, per_page: 100 });
    runs.push(...found.flatMap((page) => page.workflow_runs));
  });
  return runs
    .filter((r) => r.created_at >= from && r.created_at < to)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((r) => ({
      id: r.id,
      sha: r.head_sha,
      event: r.event,
      branch: r.head_branch,
      conclusion: r.conclusion,
      attempt: r.run_attempt,
      createdAt: r.created_at,
      jobs: [],
      earlier: [],
    }));
}

async function readJobs(repo, run) {
  const rerun = run.attempt > 1 && run.conclusion === "success";
  if (!rerun && !(onMain(run) && finished(run))) return [];
  run.jobs = await jobsOf(repo, run.id, null);
  if (!rerun) return failedJobs(run.jobs);
  for (let attempt = 1; attempt < run.attempt; attempt++) {
    run.earlier.push(...(await jobsOf(repo, run.id, attempt)));
  }
  return failedJobs(run.earlier);
}

async function fetchWorld(from, to) {
  const repo = `repos/${repository()}`;
  const runs = await listRuns(repo, from, to);
  const failed = [];
  await each(runs, async (run) => failed.push(...(await readJobs(repo, run))));
  const tests = {};
  await each(failed, async (job) => {
    tests[job.id] = testsIn(await logOf(repo, job.id));
  });
  const labelled = await pages(`${repo}/issues`, {
    labels: "flaky-test",
    state: "all",
    per_page: 100,
  });
  const flaky = labelled.flat().map((i) => ({
    number: i.number,
    title: i.title,
    body: i.body ?? "",
    closedAt: i.closed_at,
  }));
  return { from, to, runs, tests, flaky };
}

const failedJobs = (jobs) =>
  jobs.filter((j) => j.conclusion === "failure" && !SUMMARY_JOBS.test(j.name));

function fileIssues(report) {
  return report.toFile.map((candidate) => {
    const { title, body } = issueFor(candidate, report);
    const path = join(tmpdir(), `ci-flake-${process.pid}-${candidate.runs[0].id}.md`);
    writeFileSync(path, body);
    const url = execFileSync(
      "gh",
      [
        "issue",
        "create",
        "--title",
        title,
        "--body-file",
        path,
        "--label",
        "bug:new",
        "--label",
        "flaky-test",
      ],
      GH,
    ).trim();
    return Number(url.split("/").pop());
  });
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      days: { type: "string", default: "28" },
      end: { type: "string" },
      file: { type: "boolean", default: false },
      input: { type: "string" },
      dump: { type: "string" },
    },
  });
  const days = Number(options.days);
  const end = new Date(options.end ?? Date.now());
  if (!Number.isInteger(days) || days < 1 || Number.isNaN(end.getTime())) {
    console.error(
      "usage: ci-flake.mjs [--days <n>] [--end <iso>] [--file] [--input <f>] [--dump <f>]",
    );
    process.exit(2);
  }
  const from = new Date(end.getTime() - days * DAY_MS).toISOString();
  const world =
    options.input === undefined
      ? await fetchWorld(from, end.toISOString())
      : JSON.parse(readFileSync(options.input, "utf8"));
  if (options.dump !== undefined) writeFileSync(options.dump, JSON.stringify(world));
  const report = flakeReport(world);
  const filed = options.file ? fileIssues(report) : null;
  console.log(reportText(report, filed));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
