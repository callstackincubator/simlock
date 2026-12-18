// journey-results.mjs release <briefs> <reports> <revision> [--accept]
// Compare numbered release briefs or nightly [journey:id] observations on this host.
// --accept explicitly advances a complete baseline after reconciliation. --apply never does.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { knownPath } from "./slow-lane-triage.mjs";

export function compareJourneys(scope, commit, cases, complete, accept) {
  const path = join(dirname(knownPath()), `accepted-${scope}.json`);
  const prior = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { commit: "no baseline", passed: [] };
  console.log(`journeys: ${scope} ${prior.commit} -> ${commit}`);
  const current = compareCases(new Set(prior.passed), cases);
  const clean = complete && current !== null && current.length > 0;
  if (!clean) console.log("journeys: incomplete, previous baseline retained");
  if (!accept) return;
  if (!clean || !commit) throw new Error("cannot accept incomplete journey evidence");
  mkdirSync(dirname(path), { recursive: true });
  const pending = `${path}.${process.pid}`;
  writeFileSync(pending, JSON.stringify({ commit, passed: current }), { flag: "wx" });
  renameSync(pending, path);
}

function compareCases(passed, cases) {
  const current = [];
  const expected = new Set([...passed, ...cases.keys()]);
  for (const id of expected) {
    const status = cases.get(id) ?? "missing";
    if (status === "passed") {
      current.push(id);
      if (!passed.has(id)) console.log(`gained: ${id}`);
    } else {
      console.log(`${passed.has(id) ? "lost" : "unresolved"}: ${id} ${status}`);
    }
  }
  return current.length === expected.size ? current : null;
}

export function recordJourneys(cases, tests) {
  for (const test of tests) {
    for (const [, id] of test.name.matchAll(/\[journey:([a-z0-9-]+)\]/g)) {
      if (!cases.has(id) || cases.get(id) === "passed") cases.set(id, test.state);
    }
  }
}

function releaseCases(briefs, reports) {
  const cases = new Map();
  for (const name of readdirSync(briefs).filter((f) => f.endsWith(".md"))) {
    const id = /^(\d+)-/.exec(name)?.[1];
    if (!id || cases.has(id)) throw new Error(`expected unique numbered brief: ${name}`);
    const path = join(reports, name);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const title = text.split(/\r?\n/, 1)[0];
    const prefix = `# ${name.slice(0, -3)}: `;
    const status = title.startsWith(prefix) ? title.slice(prefix.length).trim() : "";
    cases.set(id, { PASS: "passed", FAIL: "failed", BLOCKED: "blocked" }[status] ?? "missing");
  }
  return cases;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, briefs, reports, commit, flag] = process.argv.slice(2);
  if (command !== "release" || !commit || (flag && flag !== "--accept"))
    throw new Error("usage: journey-results.mjs release <briefs> <reports> <revision> [--accept]");
  compareJourneys("release", commit, releaseCases(briefs, reports), true, flag === "--accept");
}
