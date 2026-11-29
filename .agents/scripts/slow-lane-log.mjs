#!/usr/bin/env node
// `node .agents/scripts/slow-lane-log.mjs not-run <log>`: one line per reason a slow-lane run left
// tests unrun, `not run: <reason>: <n> tests in <files>`; nothing when every test ran.
// `scripts/slow-e2e.sh status` prints these lines after its counts.
//
// The module reads a lane log: the progress reporter's `SLOW START|END|ERROR` lines, the
// `SLOW BUDGET` lines of withinBudget, and the lines the lane script writes itself: `SLOW ARGS`
// (the run's arguments, a JSON array), `SLOW PLATFORM <ios|android> present|missing: <why>|unknown: <why>`
// and `SLOW LOAD <1-minute load> on <cores> cores` once a minute.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const STAMP = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) SLOW (\w+) ?(.*)$/;

export function parseLog(text) {
  const log = { args: [], platforms: {}, loads: [], budgets: [], tests: [] };
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    const match = STAMP.exec(line);
    if (match !== null) READERS[match[2]]?.(log, Date.parse(match[1]), match[3]);
  }
  return log;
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
    const [file, ...name] = rest.split(" > ");
    log.tests.push({ file, name: name.join(" > "), state: "running", start: t, end: null });
  },
  END: (log, t, rest) => {
    const match = /^(\w+) \d+s (.*)$/.exec(rest);
    if (match === null) return;
    const [file, ...name] = match[2].split(" > ");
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
    return !new RegExp(args[at + 1]).test(test.name.replaceAll(" > ", " "));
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
  if (command !== "not-run" || path === undefined) {
    console.error("usage: slow-lane-log.mjs not-run <log>");
    process.exit(64);
  }
  for (const line of notRunLines(parseLog(readFileSync(path, "utf8")))) console.log(line);
}
