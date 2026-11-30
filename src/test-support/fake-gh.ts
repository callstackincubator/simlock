import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fakeCommandEnv, writeFakeCommand } from "./fake-command.js";

/**
 * why: the scripts under `.agents/scripts/` read GitHub through `gh api`; this fake answers each
 * call from a route table, as GitHub shapes the reply, so a test sees what the script reads.
 *
 * A route's key is the API path, then `?` and the call's `-f` fields other than `per_page` and
 * `page`, sorted and joined with `&`; a key that is the path alone answers any call of that path
 * no fuller key matches. A page past the first answers `[]`, unless a key that also holds
 * `page=<n>` names that page. A value `{ $status, $message }` fails
 * the call as gh does, `{ $text }` prints raw text (a job log), and `{ $issues: { "<n>": node } }`
 * answers a GraphQL query of `i<n>: issue(...)` aliases with those nodes. A call with no route
 * fails, naming its key.
 */
const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.FAKE_GH_ROUTES;
const routes = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(file + ".log", JSON.stringify(args) + "\n");
const fields = [];
let path = null;
let query = null;
for (let at = 1; at < args.length; at++) {
  const word = args[at];
  if (word === "-X") at++;
  else if (word === "-q") query = args[++at];
  else if (word === "-f" || word === "-F") fields.push(args[++at]);
  else if (!word.startsWith("-") && path === null) path = word;
}
const page = Number((fields.find((f) => f.startsWith("page=")) ?? "page=1").slice(5));
const keyed = fields.filter((f) => !/^(per_page|page)=/.test(f)).sort();
const key = path === "graphql" || keyed.length === 0 ? path : path + "?" + keyed.join("&");
const paged = path + "?" + fields.filter((f) => !/^per_page=/.test(f)).sort().join("&");
const exact = paged in routes;
const hit = exact ? routes[paged] : key in routes ? routes[key] : routes[path];
const fail = (text, code) => { process.stderr.write(text + "\n"); process.exit(code); };
if (args[0] !== "api" || hit === undefined) fail("fake gh: no route for " + key, 9);
if (hit.$status !== undefined) fail("gh: " + (hit.$message ?? "Not Found") + " (HTTP " + hit.$status + ")", 1);
if (hit.$text !== undefined) { process.stdout.write(hit.$text); process.exit(0); }
let out = hit;
if (hit.$issues !== undefined) {
  const repository = {};
  const text = fields.find((f) => f.startsWith("query=")) ?? "";
  for (const [, n] of text.matchAll(/i(\d+): issue\(/g)) repository["i" + n] = hit.$issues[n] ?? null;
  out = { data: { repository } };
} else if (page > 1 && !exact) out = [];
if (query === ".login") { process.stdout.write(out.login + "\n"); process.exit(0); }
process.stdout.write(JSON.stringify(args.includes("--slurp") ? [out] : out));
`;

export interface FakeGh {
  readonly env: NodeJS.ProcessEnv;
  calls(): string[][];
}

export function fakeGh(routes: Record<string, unknown>): FakeGh {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const file = join(dir, "routes.json");
  writeFileSync(file, JSON.stringify(routes));
  writeFileSync(`${file}.log`, "");
  writeFakeCommand(dir, "gh", FAKE_GH);
  return {
    env: { ...process.env, ...fakeCommandEnv(dir), FAKE_GH_ROUTES: file, GH_REPO: "o/r" },
    calls: () =>
      readFileSync(`${file}.log`, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as string[]),
  };
}

export function graphqlIssue(
  number: number,
  extra: { labels?: string[]; assignees?: string[]; state?: string; body?: string } = {},
) {
  return {
    number,
    state: extra.state ?? "OPEN",
    body: extra.body ?? "",
    labels: { nodes: (extra.labels ?? []).map((name) => ({ name })) },
    assignees: { nodes: (extra.assignees ?? []).map((login) => ({ login })) },
    parent: null,
    subIssues: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] },
  };
}
