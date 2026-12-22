#!/usr/bin/env node
// `node .agents/scripts/slow-lane-log.mjs summary <log>`: one `failed: <file> > <suite>: <error>`
// line per failure that is no test's (a suite's hook, a file's collection, the run), then one
// `not run: <reason>: <n> tests in <files>` line per reason the run left tests unrun.
// `scripts/slow-e2e.sh status` prints these lines after its counts.
//
// The module reads a lane log: the progress reporter's `SLOW START|END|ERROR` lines, the
// `SLOW BUDGET` lines of withinBudget, and the lines the lane script writes itself: `SLOW ARGS`
// (the run's arguments, a JSON array), `SLOW PLATFORM <ios|android> present|missing: <why>|unknown: <why>`
// and `SLOW LOAD <1-minute load> on <cores> cores` once a minute. A suite whose hook failed and a
// file that failed to load name no failed test: vitest's own ` FAIL  |e2e| <file> > <suite>` and
// ` FAIL  |e2e| <file> [ <file> ]` lines make them failures, and a run that exited non-zero with no
// failure in its log is one failure of the run.
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const STAMP = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) SLOW (\w+) ?(.*)$/;
// why: vitest names the project of a config with projects, as the lane's has: ` FAIL  |e2e| e2e/x.test.ts > suite`, or ` FAIL   e2e  e2e/x.test.ts > suite` once colors are stripped.
const SUITE_FAIL =
  /^\s*FAIL\s+(?:\|[^|]*\|\s+|\S+\s+(?=\S+\.test\.ts))?(\S+\.test\.ts)(?: > (.*?)| \[ .* \])\s*$/;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function parseLog(text, { exit } = {}) {
  const log = { args: [], platforms: {}, loads: [], budgets: [], tests: [] };
  const lines = text.replaceAll("\r\n", "\n").replace(ANSI, "").split("\n");
  const suites = [];
  lines.forEach((line, i) => {
    const match = STAMP.exec(line);
    if (match !== null) READERS[match[2]]?.(log, Date.parse(match[1]), match[3]);
    const failed = SUITE_FAIL.exec(line);
    if (failed !== null)
      suites.push({ file: failed[1], name: failed[2] ?? "", error: nextLine(lines, i) });
  });
  for (const suite of suites) addSuite(log, suite);
  if (exit !== undefined && exit !== "0" && failures(log).length === 0) {
    const last =
      lines
        .filter((l) => l.trim() !== "" && STAMP.exec(l) === null)
        .at(-1)
        ?.trim() ?? "";
    log.tests.push({
      file: "",
      name: "",
      state: "failed",
      scope: "run",
      error: `the run exited ${exit} and its log names no failed test; its last line: ${last}`,
    });
  }
  return log;
}

function nextLine(lines, i) {
  return (
    lines
      .slice(i + 1)
      .find((l) => l.trim() !== "")
      ?.trim() ?? ""
  );
}

// why: vitest lists a failed test under its Failed Tests in the same FAIL form; only a name no failed test has is a suite.
function addSuite(log, suite) {
  if (log.tests.some((t) => t.file === suite.file && t.name === suite.name && t.state === "failed"))
    return;
  if (
    log.tests.some((t) => t.scope !== undefined && t.file === suite.file && t.name === suite.name)
  )
    return;
  const scope = suite.name === "" ? "file" : "suite";
  log.tests.push({ ...suite, state: "failed", scope });
}

/** why: a suite failure's tests show as skipped; they did not run because it failed. */
function underFailed(log, test) {
  return log.tests.some(
    (s) =>
      s.scope !== undefined &&
      s.file === test.file &&
      (s.name === "" || test.name.startsWith(`${s.name} > `)),
  );
}

// why: a log written by an earlier run printed a Windows path with backslashes; a PR's diff and vitest's own FAIL lines use slashes.
function posix(rest) {
  const at = rest.indexOf(" > ");
  return at === -1 ? rest : rest.slice(0, at).replaceAll("\\", "/") + rest.slice(at);
}

const READERS = {
  ARGS: (log, _t, rest) => {
    try {
      log.args = JSON.parse(rest);
    } catch {
      log.args = [];
    }
  },
  PLATFORM: (log, _t, rest) => {
    const match = /^(\w+) (present|missing|unknown)(?:: (.*))?$/.exec(rest);
    if (match) log.platforms[match[1]] = { state: match[2], why: match[3] ?? "" };
  },
  LOAD: (log, t, rest) => {
    const match = /^([\d.]+) on (\d+) cores/.exec(rest);
    if (match) log.loads.push({ t, load: Number(match[1]), cores: Number(match[2]) });
  },
  BUDGET: (log, t, rest) => {
    const match =
      /^(.*): (\d+) ms of (\d+) ms \((\d+) ms x ([\d.]+), load ([\d.]+) on (\d+) cores\)/.exec(
        rest,
      );
    if (match === null) return;
    const [, name, measured, allowed, budget, scale, load, cores] = match;
    log.budgets.push({ t, name, measured: +measured, allowed: +allowed, budget: +budget });
    log.budgets.at(-1).scale = +scale;
    log.loads.push({ t, load: +load, cores: +cores });
  },
  START: (log, t, rest) => {
    const [file, ...name] = posix(rest).split(" > ");
    log.tests.push({ file, name: name.join(" > "), state: "running", start: t, end: null });
  },
  END: (log, t, rest) => {
    const match = /^(\w+) \d+s (.*)$/.exec(rest);
    if (match === null) return;
    const [file, ...name] = posix(match[2]).split(" > ");
    const full = name.join(" > ");
    const open = log.tests.findLast((x) => x.file === file && x.name === full && x.end === null);
    const test = open ?? { file, name: full, start: t };
    if (open === undefined) log.tests.push(test);
    Object.assign(test, { state: match[1], end: t, error: "" });
  },
  ERROR: (log, _t, rest) => {
    const last = log.tests.findLast((x) => x.end !== null);
    if (last !== undefined && last.error === "") last.error = rest;
  },
};

/** why: the exit code makes a run that failed outside any test a failure. */
export function readLog(path) {
  const exit = existsSync(`${path}.exit`) ? readFileSync(`${path}.exit`, "utf8").trim() : undefined;
  return parseLog(readFileSync(path, "utf8"), { exit });
}

/** why: a suite's, a file's or the run's failure has no test title of its own. */
export function label(test) {
  if (test.scope === "run") return test.file ? `the run of ${test.file}` : "the run";
  if (test.scope === "file") return `${test.file} (loading the file, or a hook outside its suites)`;
  return `${test.file} > ${test.name}${test.scope === "suite" ? " (a hook of the suite)" : ""}`;
}

export function failures(log) {
  return log.tests.filter((test) => test.state === "failed");
}

const PLATFORM_WORDS = {
  android: /android|emulator|\badb\b|pixel/i,
  ios: /\bios\b|simulator|simctl|iphone|ipad|\bduo\b|devicehub/i,
};

/** why: a slow file names its platform in its file name or its describe titles ("(iOS)", "Android smoke"). */
export function platformOf(test) {
  for (const text of [test.file.replace(/^.*\//, ""), test.name]) {
    const named = Object.keys(PLATFORM_WORDS).filter((p) => PLATFORM_WORDS[p].test(text));
    if (named.length === 1) return named[0];
  }
  return null;
}

function blindName(test) {
  let name = test.name;
  for (const words of Object.values(PLATFORM_WORDS))
    name = name.replace(new RegExp(words, "gi"), "*");
  return `${test.file} > ${name}`;
}

/**
 * why: a skipped test must never read as a pass, so each gets a reason. One the run's `-t` left
 * out or its `--bail=1` never reached is dropped: nobody asked for it.
 */
export function notRun(log) {
  const ran = new Map(log.tests.filter((t) => t.state !== "skipped").map((t) => [blindName(t), t]));
  const bailedAt = log.args.includes("--bail=1") ? failures(log)[0]?.end : undefined;
  const reasons = [];
  for (const test of log.tests.filter((t) => t.state === "skipped")) {
    const reason = skipReason(log, test, ran, bailedAt);
    if (reason !== null) reasons.push({ ...test, reason });
  }
  return reasons;
}

function skipReason(log, test, ran, bailedAt) {
  if (underFailed(log, test)) return "its suite failed";
  if (bailedAt !== undefined && test.end >= bailedAt) return null;
  if (filteredOut(log.args, test)) return null;
  const platform = platformOf(test);
  const found = log.platforms[platform];
  if (found?.state === "missing") return `${platform} missing${found.why ? ` (${found.why})` : ""}`;
  const twin = ran.get(blindName(test));
  if (twin !== undefined && platformOf(twin) !== platform) {
    return `the file runs this case on ${platformOf(twin)} only`;
  }
  return "skipped by its file on this machine";
}

function filteredOut(args, test) {
  const at = args.indexOf("-t");
  if (at === -1 || args[at + 1] === undefined) return false;
  try {
    // why: vitest matches -t against the test's names joined with " > ", as the reporter prints them.
    return !new RegExp(args[at + 1]).test(test.name);
  } catch {
    return !test.name.includes(args[at + 1]);
  }
}

export function notRunLines(log) {
  const byReason = new Map();
  for (const test of notRun(log)) {
    const group = byReason.get(test.reason) ?? { count: 0, files: new Set() };
    group.count += 1;
    group.files.add(test.file);
    byReason.set(test.reason, group);
  }
  return [...byReason].map(
    ([reason, { count, files }]) =>
      `not run: ${reason}: ${count} test${count === 1 ? "" : "s"} in ${[...files].join(", ")}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, path] = process.argv.slice(2);
  if (command !== "summary" || path === undefined) {
    console.error("usage: slow-lane-log.mjs summary <log>");
    process.exit(64);
  }
  const log = readLog(path);
  for (const test of failures(log).filter((t) => t.scope !== undefined)) {
    console.log(`failed: ${label(test)}: ${test.error}`);
  }
  for (const line of notRunLines(log)) console.log(line);
}
