#!/usr/bin/env node
// The whole slow lane on main, report only. From any checkout of this repo:
//
//   node .agents/scripts/slow-lane-nightly.mjs plan            the files, in order, and the runs
//   node .agents/scripts/slow-lane-nightly.mjs start [--apply] starts the night's run, detached
//   node .agents/scripts/slow-lane-nightly.mjs report <state> [--apply|--accept]   report; --accept reconciles the journey baseline
//
// `start` exits 75 when a slow-lane run holds the lane, before it makes anything. Else it makes
// a detached worktree at origin/main, prints the state file's path and leaves a detached process
// that runs each non-phone slow file there as its own lane run (`scripts/slow-e2e.sh <file>`, no
// bail), in name order, so each file's minutes and failures are its own and the lane is free
// between files. A delivery that takes the lane meanwhile stops the night: the files left are
// `not run: the lane was busy`. Each file's wait ends after 120 min with `scripts/slow-e2e.sh
// stop <that run's token>`. Then it reserves the machine for the driver contract and recorder of
// CONTRACT below (skipped, with a `not run` line, where src/drivers/driver-contract-real.test.ts
// is missing) and reports `recordings changed: <files>` when src/drivers/recordings differs. At
// the end it runs `report`, then `scripts/slow-e2e.sh clean`, and removes the worktree.
//
// `report` prints, per failed test, the issue it would open (title, body) or the comment it
// would add to the open one for that test, then the `not run:` lines and the known list. With
// `--apply` it files them with `gh` and writes the known list `scripts/slow-e2e.sh triage` reads
// (`~/.cache/simlock-slow-lane/nightly/known.json`). Without --apply or --accept, nothing is written.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { failures, label, notRunLines, readLog } from "./slow-lane-log.mjs";
import { knownPath, rerunCommand } from "./slow-lane-triage.mjs";
import { compareJourneys, recordJourneys } from "./journey-results.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE_WAIT_MS = 120 * 60_000;
const POLL_MS = Number(process.env.SIMLOCK_NIGHTLY_POLL_MS ?? 30_000);
export const MARKER = "slow-nightly:";
const CONTRACT_TEST = "src/drivers/driver-contract-real.test.ts";
const RECORDINGS = "src/drivers/recordings";
const CONTRACT = [
  {
    env: { SIMLOCK_DRIVER_CONTRACT: "all", SIMLOCK_RECORD_TOOLS: RECORDINGS },
    args: ["exec", "vitest", "run", "--project", "unit", "--tags-filter=slow", CONTRACT_TEST],
  },
  {
    env: { SIMLOCK_RECORD_TOOLS: RECORDINGS },
    args: ["exec", "vitest", "run", "--project", "unit", "src/drivers/record-tools.test.ts"],
  },
  { env: {}, args: ["run", "test:recording-diff"] },
];
const shown = (step) =>
  [...Object.entries(step.env).map(([k, v]) => `${k}=${v}`), "pnpm", ...step.args].join(" ");
const CONTRACT_WAIT_MS = 60 * 60_000;

const run = (cmd, args, cwd) =>
  spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** why: phone files need a person or a phone plugged in, which no night has. */
export function laneFiles(root, rev = "HEAD") {
  const listed = run("git", ["ls-tree", "--name-only", `${rev}:e2e`], root).stdout.split("\n");
  return listed
    .filter((name) => /^slow-.*\.test\.ts$/.test(name))
    .map((name) => `e2e/${name}`)
    .filter(
      (file) =>
        !/tags:\s*\[[^\]]*"physical(-manual)?"/.test(
          run("git", ["show", `${rev}:${file}`], root).stdout,
        ),
    )
    .sort();
}

function laneScript(root, args) {
  return run(join(root, "scripts", "slow-e2e.sh"), args, root);
}

function plan(root) {
  const sha = run("git", ["rev-parse", "origin/main"], root).stdout.trim();
  const files = laneFiles(root, sha);
  console.log(
    `would run at origin/main ${sha}, in a detached worktree, ${files.length} files, one lane run each, in this order:`,
  );
  files.forEach((file, i) => console.log(`  ${i + 1}. scripts/slow-e2e.sh ${file}`));
  const onMain = run("git", ["cat-file", "-e", `${sha}:${CONTRACT_TEST}`], root).status === 0;
  if (!onMain) console.log(`then not run: driver contract: ${CONTRACT_TEST} is not on main yet`);
  else for (const step of CONTRACT) console.log(`then, holding the lane lock: ${shown(step)}`);
}

function stateDir() {
  return join(dirname(knownPath()), "runs");
}

function start(root, apply) {
  const eligible = reservation(root, "host");
  if (eligible.status !== 0) {
    console.error(eligible.stderr.trim());
    process.exit(69);
  }
  if (laneScript(root, ["status"]).stdout.startsWith("running")) {
    console.error("busy: a slow-lane run holds the lane; the nightly run does not start");
    process.exit(75);
  }
  run("git", ["fetch", "-q", "origin", "main"], root);
  const sha = run("git", ["rev-parse", "origin/main"], root).stdout.trim();
  const made = run(join(HERE, "worktree.sh"), ["--detach", sha, "--prepare"], root);
  const worktree = made.stdout.trim().split("\n").at(-1);
  if (made.status !== 0 || !existsSync(worktree ?? "")) {
    console.error(`the worktree at ${sha} was not made: ${made.stderr.trim()}`);
    process.exit(1);
  }
  mkdirSync(stateDir(), { recursive: true });
  const state = join(stateDir(), `${new Date().toISOString().slice(0, 16).replace(":", "")}.json`);
  writeFileSync(state, JSON.stringify({ commit: sha, main: root, worktree, files: [] }, null, 2));
  const out = openSync(state.replace(/\.json$/, ".txt"), "a");
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "run", state, ...(apply ? ["--apply"] : [])],
    {
      cwd: worktree,
      detached: true,
      stdio: ["ignore", out, out],
    },
  );
  child.unref();
  console.log(state);
}

async function waitForExit(log, root, owner) {
  const deadline = Date.now() + FILE_WAIT_MS;
  while (!existsSync(`${log}.exit`) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  if (existsSync(`${log}.exit`)) return readFileSync(`${log}.exit`, "utf8").trim();
  if (owner) laneScript(root, ["stop", owner]);
  return "timeout";
}

async function laneRuns(state, root, save) {
  let stop = null;
  for (const file of laneFiles(root)) {
    if (stop !== null) {
      state.files.push({ file, status: stop });
      continue;
    }
    const started = laneScript(root, [file]);
    const began = Date.now();
    if (started.status !== 0) {
      stop =
        started.status === 75
          ? "the lane was busy"
          : `the lane was unfit: ${started.stderr.trim()}`;
      state.files.push({ file, status: stop });
      continue;
    }
    const log = started.stdout.trim().split("\n").at(-1);
    const owner = /^owner: ([a-f0-9]{32})$/m.exec(started.stderr)?.[1];
    state.files.push({ file, log, status: "running" });
    save();
    Object.assign(state.files.at(-1), {
      status: `exit ${await waitForExit(log, root, owner)}`,
      minutes: Math.round((Date.now() - began) / 60_000),
    });
    save();
  }
  return stop;
}

// why: whatever fails on the way, the night's simulators and its prepared worktree must not outlive it.
async function runAll(statePath, apply) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const root = state.worktree;
  const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
  try {
    const stop = await laneRuns(state, root, save);
    state.contract = stop === null ? contractStep(root, statePath) : { status: `not run: ${stop}` };
    save();
    report(statePath, apply);
  } finally {
    const cleaned = laneScript(root, ["clean"]);
    console.log(
      cleaned.status === 0
        ? (cleaned.stdout ?? "").trim()
        : `clean did not run: ${cleaned.error?.message ?? (cleaned.stderr ?? "").trim()}`,
    );
    removeWorktree(state);
  }
}

export function removeWorktree(state) {
  const removed = run("git", [
    "-C",
    state.main ?? state.worktree,
    "worktree",
    "remove",
    "--force",
    state.worktree,
  ]);
  console.log(
    removed.status === 0
      ? `removed ${state.worktree}`
      : `the worktree ${state.worktree} stays: ${(removed.stderr ?? "").trim()}`,
  );
}

// why: the contract has no detached test runner, so the nightly process owns the reservation.
const reservation = (root, ...args) => run(join(HERE, "../../scripts/slow-e2e.sh"), args, root);

export function contractStep(root, statePath) {
  if (!existsSync(join(root, CONTRACT_TEST)))
    return { status: `not run: driver contract: ${CONTRACT_TEST} is not on main yet` };
  const log = statePath.replace(/\.json$/, "-contract.log");
  const claim = reservation(root, "reserve", "nightly", String(process.pid));
  if (claim.status === 75) return { status: "not run: driver contract: the lane was busy" };
  if (claim.status !== 0)
    return { status: `not run: driver contract: ${claim.error?.message ?? claim.stderr.trim()}` };
  const token = claim.stdout.trim();
  let status;
  try {
    status = runContract(root, token, log);
  } finally {
    const released = reservation(root, "release", token);
    if (released.status !== 0) console.error("contract release failed", released.stderr);
  }
  const changed = run("git", ["status", "--short", RECORDINGS], root)
    .stdout.split("\n")
    .filter(Boolean);
  if (changed.length > 0)
    writeFileSync(`${log}.diff`, run("git", ["diff", RECORDINGS], root).stdout);
  return { status, log, changed: changed.map((line) => line.slice(3)) };
}

function runContract(root, token, log) {
  const env = {
    ...process.env,
    SIMLOCK_SLOW_RUNNER: String(process.pid),
    TMPDIR: `${process.env.SIMLOCK_SLOW_TMP ?? "/tmp/simlock-slow"}/`,
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  for (const step of CONTRACT) {
    if (reservation(root, "heartbeat", token).status !== 0) {
      return "failed: driver contract lost its machine reservation";
    }
    const done = spawnSync("pnpm", step.args, {
      cwd: root,
      env: { ...env, ...step.env },
      encoding: "utf8",
      timeout: CONTRACT_WAIT_MS,
    });
    writeFileSync(log, `$ ${shown(step)}\n${done.stdout ?? ""}${done.stderr ?? ""}\n`, {
      flag: "a",
    });
    if (done.status !== 0)
      return `failed: ${shown(step)} exited ${done.status ?? "on its timeout"}`;
  }
  return "passed";
}

export function contractLines(contract) {
  if (contract === undefined) return [];
  if (contract.status.startsWith("not run")) return [contract.status];
  const lines = [`driver contract: ${contract.status}, log ${contract.log}`];
  if (contract.changed.length > 0)
    lines.push(`recordings changed: ${contract.changed.join(", ")} (diff ${contract.log}.diff)`);
  return lines;
}

export function issueText(test, night) {
  const short = (test.name.split(" > ").at(-1) || label(test)).slice(0, 60);
  const base = test.file.replace(/^.*\//, "");
  const marker = `<!-- ${MARKER} ${label(test)} -->`;
  const sha = night.commit.slice(0, 9);
  const title = `slow lane on main: ${base} "${short}" fails`;
  const body = [
    "### What happened",
    "",
    `The nightly slow-lane run on \`main\` at \`${sha}\` (${night.date}) failed ${label(test)}:`,
    "",
    "```",
    test.error || "(no error line in the log)",
    "```",
    "",
    "### What you expected",
    "",
    "The test passes on `main`.",
    "",
    "### How to reproduce",
    "",
    `From a worktree at \`${sha}\`: \`${rerunCommand(test, { args: test.args ?? [] })}\`.`,
    "",
    "### Environment",
    "",
    `The slow-lane Mac. Log \`${test.log}\`.`,
    "",
    "### Logs and evidence",
    "",
    test.scope === "run"
      ? "The run failed outside any test, so the known list does not carry it: on a PR, `scripts/slow-e2e.sh triage` sorts such a failure by a rerun at the merge base."
      : "Until this is fixed, `scripts/slow-e2e.sh triage` classes this test `base` on a PR whose run fails it.",
    "",
    marker,
    "",
    "_Written by an agent._",
  ].join("\n");
  const comment = `Still fails on \`main\` at \`${sha}\` (${night.date}): \`${(test.error || "no error line").slice(0, 300)}\`. Log \`${test.log}\`.\n\n_Written by an agent._`;
  return { title, body, comment, marker };
}

function finishedNight(state) {
  return (
    state.contract?.status === "passed" &&
    state.files.every((entry) => entry.status === "exit 0" && existsSync(entry.log ?? ""))
  );
}

function nightOf(statePath) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const tests = [];
  const journeys = new Map();
  const notRun = [];
  for (const entry of state.files) {
    if (!entry.log || !existsSync(entry.log)) {
      notRun.push(`not run: ${entry.status}: ${entry.file}`);
      continue;
    }
    const log = readLog(entry.log);
    recordJourneys(journeys, log.tests);
    // why: each nightly run is one file, so a failure of the run is that file's, with its own issue.
    for (const test of failures(log))
      tests.push({ ...test, file: test.file || entry.file, log: entry.log, args: log.args });
    notRun.push(...notRunLines(log));
  }
  const date = basename(statePath).slice(0, 10);
  return {
    commit: state.commit,
    date,
    files: state.files,
    tests,
    journeys,
    complete: finishedNight(state) && tests.length === 0,
    notRun,
    contract: contractLines(state.contract),
  };
}

function openNightlyIssues() {
  const out = execFileSync(
    "gh",
    [
      "issue",
      "list",
      "--state",
      "open",
      "--search",
      '"slow lane on main" in:title',
      "--json",
      "number,body",
      "--limit",
      "200",
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(out);
}

// why: one gh call that fails costs that test's issue, not the known list or the rest of the night.
function fileOrNote(test, night, issues, apply, errors) {
  try {
    return file(test, night, issues, apply);
  } catch (error) {
    errors.push(`gh failed for ${label(test)}: ${String(error.message ?? error).split("\n")[0]}`);
    return null;
  }
}

function file(test, night, issues, apply) {
  if (issues === null)
    throw new Error("the search for open nightly issues failed, so none is filed");
  const text = issueText(test, night);
  const open = issues.find((issue) => issue.body.includes(text.marker));
  if (open !== undefined) {
    console.log(`${apply ? "comment on" : "would comment on"} #${open.number}:\n${text.comment}\n`);
    if (apply) gh(["issue", "comment", String(open.number), "--body-file"], text.comment);
    return open.number;
  }
  console.log(`${apply ? "open" : "would open"}: ${text.title}\n${text.body}\n`);
  if (!apply) return null;
  const url = gh(
    ["issue", "create", "--title", text.title, "--label", "bug:new", "--body-file"],
    text.body,
  );
  return Number(url.trim().split("/").at(-1));
}

function gh(args, body) {
  const path = join(tmpdir(), `slow-lane-nightly-${process.pid}.md`);
  writeFileSync(path, body);
  try {
    return execFileSync("gh", [...args, path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(path, { force: true });
  }
}

function searchIssues(errors) {
  try {
    return openNightlyIssues();
  } catch (error) {
    errors.push(
      `gh failed searching open nightly issues: ${String(error.message ?? error).split("\n")[0]}`,
    );
    return null;
  }
}

export function report(statePath, apply, accept = false) {
  const night = nightOf(statePath);
  compareJourneys("nightly", night.commit, night.journeys, night.complete, accept);
  for (const entry of night.files) {
    console.log(
      `${entry.file}: ${entry.status}${entry.minutes === undefined ? "" : `, ${entry.minutes} min`}`,
    );
  }
  const errors = [];
  const issues = night.tests.length > 0 ? searchIssues(errors) : [];
  const filed = night.tests.map((test) => ({
    test,
    issue: fileOrNote(test, night, issues, apply, errors),
  }));
  // why: a run's failure names no test; as a known entry it would make any crashed PR run `base`.
  const known = filed
    .filter(({ test }) => test.scope !== "run")
    .map(({ test, issue }) => ({
      file: test.file,
      name: test.name,
      error: test.error,
      commit: night.commit,
      issue,
    }));
  for (const error of errors) console.log(error);
  if (errors.length > 0) process.exitCode = 1;
  for (const line of [...night.notRun, ...night.contract]) console.log(line);
  const list = { commit: night.commit, date: night.date, tests: known };
  if (!apply) {
    console.log(`would write ${knownPath()}: ${known.length} known tests`);
    return;
  }
  mkdirSync(dirname(knownPath()), { recursive: true });
  writeFileSync(knownPath(), JSON.stringify(list, null, 2));
  console.log(`wrote ${knownPath()}: ${known.length} known tests`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, path] = process.argv.slice(2);
  const apply = process.argv.includes("--apply");
  const root = run("git", ["rev-parse", "--show-toplevel"], process.cwd()).stdout.trim();
  if (command === "plan") plan(root);
  else if (command === "start") start(root, apply);
  else if (command === "run" && path) await runAll(path, apply);
  else if (command === "report" && path) report(path, apply, process.argv.includes("--accept"));
  else {
    console.error("usage: slow-lane-nightly.mjs plan | start [--apply] | report <state> [--apply]");
    process.exit(64);
  }
}
