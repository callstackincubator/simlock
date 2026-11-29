#!/usr/bin/env node
// `scripts/slow-e2e.sh triage <log> [--base-log <log>]... [--no-load] [--load <n> --cores <n>]`,
// from the PR's worktree: sorts a slow-lane run's failed tests before anyone starts a fix run.
// One line per failure (a test, or a suite's hook, a file's collection or the whole run that failed
// outside any test), `<class> <file> > <title>: <why>`, the first class that holds:
//
//   flaky     an open `flaky-test` issue names the file, and the test's title when it quotes one
//   base      the last nightly run on main failed it too (its known list)
//   load      the host was over 2 per core while it ran, or over 1 per core and it failed a
//             withinBudget bound or a wait; the next line, `  rerun alone at the head: <command>`,
//             is the run that checks it; `--no-load` skips this class (that rerun failed too)
//   reach     the PR changed the test file (a changed helper or src file goes to the rerun:
//             at the merge base the old code runs, so the rerun says whether the change broke it)
//   base      it failed in a `--base-log` run at the merge base too
//   reach     it passed in a `--base-log` run at the merge base
//   unsorted  none of these; the next line, `  rerun at <merge base>: <command>`, is the run that
//             sorts it (from a worktree at the merge base, then pass its log as --base-log)
//
// Only `reach` gets a fix run. Prints `none` when nothing failed. The merge base is
// `git merge-base origin/main HEAD` unless `--base <sha>`; `--changed <file>` (one path a line)
// replaces the PR's diff, `--flaky <json>` the `gh issue list` answer and `--known <json>` the
// nightly's list, for replays. The load comes from the log's `SLOW LOAD` and `SLOW BUDGET` lines;
// `--load` and `--cores` stand in for a log that has none. Exits 0, or 64 on a usage error.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { failures, label, readLog } from "./slow-lane-log.mjs";

// why: withinBudget's MAX_SCALE (e2e/helpers/budget.ts): past twice the core count even a scaled bound cannot hold.
export const LOAD_LIMIT = 2;
const WAIT_ERROR = /timed out|took too long|ETIMEDOUT|Timeout|^SLOW BUDGET/i;

export function knownPath(env = process.env) {
  return join(
    env.SIMLOCK_SLOW_TOOLS ?? join(homedir(), ".cache", "simlock-slow-lane"),
    "nightly",
    "known.json",
  );
}

/** why: an issue that quotes a title names that test only; one that quotes none names its whole file. */
export function flakyIssue(test, issues) {
  const base = test.file.replace(/^.*\//, "");
  const stem = base.replace(/\.test\.ts$/, "");
  return issues.find((issue) => {
    const text = `${issue.title}\n${issue.body ?? ""}`;
    if (stem === "" || !new RegExp(`(^|[^\\w-])${stem}([^\\w-]|\\.test|$)`).test(text))
      return false;
    const quoted = [...text.matchAll(/["“`]([^"”`\n]{12,})["”`]/g)]
      .map((m) => m[1])
      .filter((q) => !q.includes(stem) && !q.includes("/"));
    return quoted.length === 0 || quoted.some((q) => quotes(q, test.name));
  });
}

// why: an issue shortens a long title with "…" or "...", at its end or in its middle.
function quotes(quoted, name) {
  const pieces = quoted
    .split(/…|\.\.\./)
    .map((p) => p.trim().replace(/^,|,$/g, "").trim())
    .filter((p) => p.length >= 8);
  let from = 0;
  for (const piece of pieces) {
    const at = name.indexOf(piece, from);
    if (at === -1) return false;
    from = at + piece.length;
  }
  return pieces.length > 0;
}

function loadWhile(test, log, fallback) {
  const from = (test.start ?? test.end) - 60_000;
  const seen = log.loads.filter((x) => x.t >= from && x.t <= test.end);
  const samples = seen.length > 0 ? seen : fallback ? [fallback] : [];
  if (samples.length === 0) return null;
  return samples.reduce((a, b) => (b.load / b.cores > a.load / a.cores ? b : a));
}

export function loadReason(test, log, fallback) {
  const host = loadWhile(test, log, fallback);
  if (host === null) return null;
  const perCore = host.load / host.cores;
  const at = `load ${host.load} on ${host.cores} cores`;
  if (perCore > LOAD_LIMIT) return `${at}, over ${LOAD_LIMIT} per core`;
  if (perCore > 1 && WAIT_ERROR.test(test.error ?? ""))
    return `${at}, and it failed a bound or a wait`;
  return null;
}

const same = (a, b) => a.file === b.file && a.name === b.name;

function fromBase(test, baseLogs) {
  for (const log of baseLogs) {
    const there =
      log.tests.find(
        (x) =>
          x.scope !== undefined &&
          x.file === test.file &&
          (x.name === "" || `${test.name} > `.startsWith(`${x.name} > `)),
      ) ?? log.tests.find((x) => same(x, test) && x.state !== "skipped");
    if (there?.state === "failed") return ["base", `fails at the merge base too: ${there.error}`];
    if (there?.state === "passed") return ["reach", "passes at the merge base"];
  }
  return null;
}

/** why: the order is the header's; a known flake or a failure on main says more than the PR's diff. */
export function classify(test, ctx) {
  const issue = flakyIssue(test, ctx.issues);
  if (issue) return ["flaky", `#${issue.number} names it`];
  // why: a run that failed outside any test names no test, so no nightly entry can stand for it.
  const known = test.scope === "run" ? undefined : ctx.known.find((k) => same(k, test));
  if (known)
    return [
      "base",
      `the nightly run on main failed it at ${known.commit.slice(0, 9)}${known.issue ? ` (#${known.issue})` : ""}`,
    ];
  const load = ctx.noLoad ? null : loadReason(test, ctx.log, ctx.host);
  if (load) return ["load", load];
  if (ctx.reached.length > 0) return ["reach", `the PR changed ${ctx.reached.join(", ")}`];
  return (
    fromBase(test, ctx.baseLogs) ?? [
      "unsorted",
      "the PR did not change its file; run it at the merge base",
    ]
  );
}

const shell = (arg) => (/^[\w./=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
const pattern = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** why: vitest matches -t against the names joined with " > "; anchored, it selects that test and no longer title. */
export function rerunCommand(test, log) {
  const args =
    test.scope === "run"
      ? log.args
      : test.scope === "file"
        ? [test.file]
        : [test.file, "-t", `^${pattern(test.name)}${test.scope === "suite" ? " > " : "$"}`];
  return `scripts/slow-e2e.sh ${args
    .filter((a) => a !== "--bail=1")
    .map(shell)
    .join(" ")} --bail=1`;
}

export function triage(log, ctx) {
  const failed = failures(log);
  if (failed.length === 0) return ["none"];
  const lines = [];
  for (const test of failed) {
    const reached = ctx.changed.filter((path) => path === test.file);
    const [kind, why] = classify(test, { ...ctx, log, reached });
    lines.push(`${kind} ${label(test)}: ${why}`);
    if (kind === "unsorted") lines.push(`  rerun at ${ctx.base}: ${rerunCommand(test, log)}`);
    if (kind === "load") lines.push(`  rerun alone at the head: ${rerunCommand(test, log)}`);
  }
  return lines;
}

function options(args) {
  const opts = { log: null, baseLogs: [], noLoad: false };
  const value = {
    "--base": "base",
    "--changed": "changed",
    "--flaky": "flaky",
    "--known": "known",
    "--load": "load",
    "--cores": "cores",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-load") opts.noLoad = true;
    else if (arg === "--base-log") opts.baseLogs.push(args[++i]);
    else if (value[arg]) opts[value[arg]] = args[++i];
    else if (opts.log === null && !arg.startsWith("--")) opts.log = arg;
    else return null;
  }
  return opts.log && !Object.values(opts).includes(undefined) ? opts : null;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function inputs(opts) {
  const base = opts.base ?? git("merge-base", "origin/main", "HEAD");
  const changed = opts.changed
    ? readFileSync(opts.changed, "utf8").split(/\r?\n/).filter(Boolean)
    : git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean);
  const issues = JSON.parse(
    opts.flaky
      ? readFileSync(opts.flaky, "utf8")
      : execFileSync(
          "gh",
          [
            "issue",
            "list",
            "--label",
            "flaky-test",
            "--state",
            "open",
            "--json",
            "number,title,body",
            "--limit",
            "200",
          ],
          { encoding: "utf8" },
        ),
  );
  const knownFile = opts.known ?? knownPath();
  const known = existsSync(knownFile)
    ? (JSON.parse(readFileSync(knownFile, "utf8")).tests ?? [])
    : [];
  const host =
    opts.load && opts.cores ? { load: Number(opts.load), cores: Number(opts.cores) } : null;
  const baseLogs = opts.baseLogs.map(readLog);
  return { base, changed, issues, known, host, baseLogs, noLoad: opts.noLoad };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const opts = options(process.argv.slice(2));
  if (opts === null) {
    console.error(
      "usage: scripts/slow-e2e.sh triage <log> [--base-log <log>]... [--no-load] [--load <n> --cores <n>] [--base <sha>] [--changed <file>] [--flaky <json>] [--known <json>]",
    );
    process.exit(64);
  }
  for (const line of triage(readLog(opts.log), inputs(opts))) console.log(line);
}
