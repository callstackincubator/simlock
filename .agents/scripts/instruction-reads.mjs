#!/usr/bin/env node
// `node .agents/scripts/instruction-reads.mjs [--since YYYY-MM-DD] [--role <stage/role>]
//      [--sessions [--repo <name>]]`: how often each role's runs open each instruction file and
// load each skill, from journaled activity or legacy transcripts. --routed disables fallback.
//
// A run is a ledger-tagged transcript (`toolchain.md`, "Review measurement"); its role is
// `<stage>/<role>`. A file counts as opened when any tool call of the run names it: a rule
// under docs/internal/agent-rules/, a skill or reference (including old briefs and the pinned
// copies a review's inputs directory holds), a flow doc, or a
// module manual (AGENTS.md). The agent's own definition is not a file it opens: the harness
// loads it. Prints one Markdown table per role: runs, then each file with the runs that
// opened it, most opened first. This is the number that judges a rewrite of the rules, the
// briefs or the router (the 2026-10-21 process review, #794, items 16 to 18).
//
// Then one table of skills per role, for the skills under `.agents/skills/` of this checkout: the
// runs that loaded each (the Skill tool, a typed `/name`, or reading the assigned SKILL.md),
// the runs that edited a path the skill holds the steps for (`skillsFor` in
// skill-paths.mjs), and how many of those never loaded it. That last number is the miss rate a
// change to a description or to edit-hook.mjs is judged by. An edited path is read relative to
// the run's working directory, or from its first `src/`, `ui/`, `e2e/`, `docs/`, `website/` or
// `packages/` folder when the file is in another checkout.
//
// --sessions adds the transcripts no ledger line tags, when their project folder names this
// repository (--repo, default the main checkout's folder name): role `session/main`, or
// `session/sub-agent` for an agent a session started.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { projectsRoot, runOf, tagOf, transcripts } from "./transcripts.mjs";
import { skillsFor } from "./skill-paths.mjs";
import { option } from "./cli-args.mjs";
import { measuredRows } from "./journal.mjs";

const since = option("--since");
const only = option("--role");
const sinceMs = since === null ? 0 : Date.parse(since);
if (since !== null && Number.isNaN(sinceMs)) {
  console.error(
    "usage: instruction-reads.mjs [--since YYYY-MM-DD] [--role <stage/role>] [--sessions [--repo <name>]]",
  );
  process.exit(64);
}
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILLS = new Set(
  readdirSync(join(ROOT, ".agents", "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name),
);
const sessions = process.argv.includes("--sessions");
const repo = sessions ? (option("--repo") ?? mainCheckoutName()) : null;
const TOP = /(?:^|\/)((?:src|ui|e2e|docs|website|packages)\/.*)$/;

const FILE = new RegExp(
  String.raw`(?:\.(?:claude|agents)/skills/[\w/.-]+\.md|docs/internal/agent-rules/[\w.-]+\.md|\.agents/briefs/[\w.-]+\.md|(?:^|["'\s/])(?:rules|briefs)/[\w.-]+\.md|review-protocol\.md|test-commands\.md|docs/internal/REVIEW\.md|docs/internal/EXPLORATION\.md|docs/internal/flows/[\w.-]+\.md|(?:src/[\w/.-]*)?AGENTS\.md)`,
  "g",
);

const byRole = new Map();
const attempts = measuredRows(false, (r) => r.started >= sinceMs);
const recorded = new Set(attempts.flatMap((r) => [`pr:${r.pr}`, `issue:${r.issue}`]));
let missing = 0;
for (const row of attempts) {
  const role = `${row.review ? "review" : row.stage}/${row.worker?.replace(/-reviewer$/, "") ?? row.stage}`;
  if (only !== null && only !== role) continue;
  if (!row.activity) {
    missing++;
    continue;
  }
  include(role, { ...row.activity, toolInputs: row.activity.opened, cwd: null });
}
if (missing)
  console.log(`Activity unavailable for ${missing} journal attempts; excluded from rates.`);
for (const file of process.argv.includes("--routed") ? [] : transcripts(projectsRoot())) {
  const tag = tagOf(file);
  if (tag && (recorded.has(`pr:${tag.pr}`) || recorded.has(`issue:${tag.issue}`))) continue;
  if (tag === null && !untagged(file)) continue;
  if (tag?.stage === "replay") continue;
  const role =
    tag === null
      ? `session/${file.includes(`${sep}subagents${sep}`) ? "sub-agent" : "main"}`
      : `${tag.stage}/${tag.role}`;
  if (only !== null && role !== only) continue;
  const run = runOf(file);
  if (Date.parse(run.startedAt ?? "") < sinceMs) continue;
  include(role, run);
}

function openedBy(run) {
  const opened = new Set();
  for (const input of run.toolInputs) {
    for (const m of input.matchAll(FILE)) {
      opened.add(
        m[0]
          .replace(/^["'\s/]/, "")
          .replace(/^\.claude\/skills\//, ".agents/skills/")
          .replace(/^rules\//, "docs/internal/agent-rules/")
          .replace(/^briefs\//, ".agents/skills/review/references/")
          .replace(/^review-protocol\.md$/, ".agents/skills/review/REVIEW.md"),
      );
    }
  }
  return opened;
}

function include(role, run) {
  const opened = openedBy(run);
  const entry = byRole.get(role) ?? { runs: 0, files: new Map(), skills: new Map() };
  entry.runs += 1;
  for (const f of opened) entry.files.set(f, (entry.files.get(f) ?? 0) + 1);
  const loaded = new Set(run.skills.map((s) => s.replace(/^.*:/, "")).filter((s) => SKILLS.has(s)));
  for (const path of opened) {
    const skill = /^\.agents\/skills\/([\w-]+)\/SKILL\.md$/.exec(path)?.[1];
    if (SKILLS.has(skill)) loaded.add(skill);
  }
  const needed = new Set(
    run.edited.flatMap((path) => skillsFor(inCheckout(path, run.cwd)).map((hit) => hit.skill)),
  );
  countSkills(entry, loaded, needed);
  byRole.set(role, entry);
}

function countSkills(entry, loaded, needed) {
  for (const skill of new Set([...loaded, ...needed])) {
    const row = entry.skills.get(skill) ?? { loaded: 0, edited: 0, missed: 0 };
    if (loaded.has(skill)) row.loaded += 1;
    if (needed.has(skill)) row.edited += 1;
    if (needed.has(skill) && !loaded.has(skill)) row.missed += 1;
    entry.skills.set(skill, row);
  }
}

if (byRole.size === 0) {
  console.log(`No ${sessions ? "" : "tagged "}runs${since ? ` since ${since}` : ""}.`);
  process.exit(0);
}
console.log(`# Instruction files opened per role${since ? `, runs since ${since}` : ""}\n`);
for (const [role, { runs, files, skills }] of [...byRole].sort()) {
  console.log(`## ${role}: ${runs} runs\n`);
  console.log("| File | Runs that opened it |\n| --- | --: |");
  for (const [f, n] of [...files].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    console.log(`| ${f} | ${n}/${runs} |`);
  }
  console.log("");
  if (skills.size === 0) continue;
  console.log(
    "| Skill | Runs that loaded it | Runs that edited its paths | Of those, without it |",
  );
  console.log("| --- | --: | --: | --: |");
  for (const [skill, row] of [...skills].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    console.log(`| ${skill} | ${row.loaded}/${runs} | ${row.edited} | ${row.missed} |`);
  }
  console.log("");
}

function untagged(file) {
  if (repo === null) return false;
  const folder = relative(projectsRoot(), file).split(sep)[0] ?? "";
  return folder.split("-").includes(repo);
}

// why: every worktree shares the main checkout's git directory, and the main checkout's folder
// name is the one in every worktree's path that T3 Code and `worktree.sh` make.
function mainCheckoutName() {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
  return basename(dirname(resolve(ROOT, common)));
}

function inCheckout(path, cwd) {
  const slashed = path.replaceAll("\\", "/");
  if (!isAbsolute(path)) return slashed;
  const under = cwd === null ? ".." : relative(cwd, path).split(sep).join("/");
  return under.startsWith("..") ? (TOP.exec(slashed)?.[1] ?? slashed) : under;
}
