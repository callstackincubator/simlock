#!/usr/bin/env node
// `node .agents/scripts/spec-lint.mjs [<issue>] [--feature | --refactor] [--body-file <f>]
// [--parent-file <f>] [--world <f>]`: the checks on a spec that need no judgement, run before
// any checker starts and when a task gets `task:ready` or a refactor `refactor:ready`. It reads the posted body (a task with its parent, a
// feature with its sub-issues) and prints one line per finding, `B <n> <section>: <what, and
// what to do>` for a blocking one and `N ...` for a note, where <n> is the issue the line is
// about (`-` for a draft with no number yet). Then `spec-lint: <b> blocking, <k> notes`; exit 1
// when anything blocks, 2 on a usage error.
//
// ## Journey selects the worked-example format (spec-session/journey.md). Check outcomes,
// parent, dependency bullets and graph, hardware and command restrictions. Require the
// example before subheadings.
// The task Journey itself says "bumps the protocol by one" for ordering against either format.
// A full-design task (legacy task template, delivery rule 7, toolchain "Slow lane"):
//   - `Part of #N.` first, equal to the GitHub parent; then `## Scope`, `## Technical spec` with
//     `### Rows`, `### Facts`, `### Modules touched`, `### Rules in play`, (`### Retired words`),
//     `### Tests`, then `## Done when`, `## Out of scope`, `## Depends on`, in that order; the
//     last line is the agent footer;
//   - no template leftovers: `#NNN`, a row of `...` cells, a `- ...` bullet, a template comment;
//   - the Technical spec holds `Commit <sha>.`; Facts has unique F numbers (a note when out of
//     order) and a Source in every row that is not docs, memory, "to re-check" or empty (docs
//     alone is a note when the Fact names code), nor names a path under `/tmp/`,
//     `/private/tmp/`, `/var/folders/` or `~/`, which nobody else can open; every
//     `path:line[-line]` in Facts, Modules
//     touched and Rules in play (a backticked `:line` takes the path before it) is a file at
//     that commit with that many lines. A path may be a unique suffix (`state/inbox.ts`).
//     `node_modules/...` and `v<version>:<path>` are another tool's source and are skipped; any
//     other path this repo lacks blocks;
//   - Modules touched names its searches; more than 20 distinct `src/<module>/` paths need a
//     Scope line saying why it cannot split;
//   - Tests opens with a line naming an existing test file; more than 10 bullets is a note and
//     more than 30 blocks, unless Scope says why it cannot split;
//   - with the parent read: every id under Rows is a row of the parent, every row the parent's
//     Task cell gives this task is under Rows, and the Tests bullets start with the ids of its
//     Behaviours rows (`B3: ...`), each once and no other;
//   - a Done when line about the slow lane, a real device or "on a Mac with" names an
//     `e2e/slow-*.test.ts` that exists, or that Modules touched adds.
// A full-design feature (legacy feature template, spec-session): `Request: #N` or `Request: none`, then its
// sections in template order and the footer, no leftovers; How it works holds a mermaid block;
// Words used is not empty; Open questions is empty or `none` once `feature:planned` (or
// closed). Its design tables, Behaviours (B), Stored state (S), Interfaces (I) and Existing code
// (X): a table with an `Id` column, or `none` (never for Behaviours), ids of the table's letter,
// each once; Existing code holds `Commit <sha>.` and its searches, and every `path:line` in the
// three tables after Behaviours is checked at that commit; Interfaces names no protocol version,
// and `EVENTS.md` when it names an event; a Schema step is `<owner> +<n>` or `none`, and no two
// tasks take the same one. Once it has sub-issues: every Task cell names a sub-issue, exactly
// one in Stored state and Interfaces, whose Used by names tasks or is `—`; every sub-issue has a Behaviours row; a task under a
// row's Used by reaches the row's task through Depends on; over the open sub-issues, each
// Depends on number exists, a closed one is a note, an open issue of another feature is a
// `depends-outside` note, a cycle blocks, and `chain <k> of <t> tasks` is printed.
// The evidence a feature body shows (spec-lint-evidence.mjs):
//   - every Behaviours row's Seam cell holds `reached: <n>/<n>`, both numbers the same, and its
//     Cases cell a `today: <result>`;
//   - every Completion conditions line names a design row id (`B3`, `S1`, `I2`, `X4`) that is a
//     row;
//   - every search of Existing code, on the `Searches:` line (several split by `;`) or in a
//     bullet under it, is `<pattern> → <n> hits: <k> rows, <m> unaffected` with k + m = n, or
//     `<pattern> → 0 hits`;
//   - a Stored state table has the columns `Written by the old version, or under the old
//     default` and `Absent or pruned`, with no empty cell (`—` says nothing applies);
//   - when the Interfaces header has a `Shown on` column, every row's cell is `—`, or names a
//     Behaviours row (`B7`) or holds `not shown:`, and every `B<n>` it names is a Behaviours row;
//   - a Behaviours, Interfaces or Existing code row cites no path under `/tmp/`,
//     `/private/tmp/`, `/var/folders/` or `~/` as evidence: inside a `ran:` clause, or right
//     after "see", "log" or "exit <n>," (or "from", for all but `~/`); a path the row says the
//     product uses is not evidence, and outside a `ran:` clause neither is one under `~/.simlock`;
//   - a note: a Behaviours or Interfaces row that names `simctl`, `adb`, `avdmanager`,
//     `sdkmanager`, `docker`, `colima`, `devicectl`, `xcrun`, or `emulator` in a code span, and
//     holds no `ran:`.
// These run only on a body whose Behaviours header has the `Seam (reached: n/n)` cell or whose
// Stored state header has one of the two columns; a body from the older template gets one note
// instead, and one whose Interfaces header lacks `Shown on` one note for that column. A task is
// never checked for them.
//
// A refactor (refactor template, delivery rule 18): `## Why`, `## Target shape`, `## Out of
// bounds`, `## Done when`, in that order, each with text; no leftovers; the footer. Nothing else
// is checked: a refactor has no Technical spec.
//
// `--feature` reads <issue> as a feature (also when its body starts with `Request:`), and
// `--refactor` as a refactor (also when it carries a `refactor:` label).
// `--body-file` reads the body from a file and `--parent-file` the parent's; either one, or
// `--world <f>` (the issues as JSON, see spec-body.mjs), reads nothing from GitHub, so a draft
// can be checked before it is posted. Paths resolve in the git repository of the working
// directory, which needs the body's commit. The repo is GH_REPO, else the origin remote.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  bullets,
  cells,
  dependsLines,
  dependsOn,
  designRows,
  graph,
  IS_FOOTER,
  issues,
  openTasks,
  printFinding,
  prose,
  readWorld,
  section,
  splitBody,
  tables,
  taskNumbers,
} from "./spec-body.mjs";
import { evidenceFindings, PRIVATE_FIX, privateEvidence } from "./spec-lint-evidence.mjs";
import {
  BECAUSE,
  BUMP,
  CANNOT_SPLIT,
  CODE_PATH,
  DESIGN,
  DOC_PATH,
  FEATURE_H2,
  HARDWARE,
  OPTIONAL,
  REFACTOR_H2,
  ROOT,
  SCHEMA_STEP,
  SLOW_TEST,
  TASK_H2,
  TASK_H3,
} from "./spec-lint-patterns.mjs";
import {
  bare,
  commandFault,
  isNone,
  lacksMermaid,
  namedPaths,
  overlaps,
  pathRefs,
  squash,
  text,
  toolchainCommands,
  touched,
} from "./spec-lint-text.mjs";

const trees = new Map();
const counts = new Map();

const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  if (at === -1) return false;
  argv.splice(at, 1);
  return true;
};
const value = (name) => {
  const at = argv.indexOf(name);
  if (at === -1) return null;
  const v = argv[at + 1];
  if (v === undefined) usage();
  argv.splice(at, 2);
  return v;
};
const asFeature = flag("--feature");
const asRefactor = flag("--refactor");
const bodyFile = value("--body-file");
const parentFile = value("--parent-file");
const worldFile = value("--world");
if (argv.length > 1 || (argv.length === 1 && !/^\d+$/.test(argv[0]))) usage();
const number = argv.length === 1 ? Number(argv[0]) : null;
if (number === null && bodyFile === null) usage();
const offline = bodyFile !== null || parentFile !== null || worldFile !== null;
const world = offline ? (readWorld(worldFile) ?? {}) : null;

const findings = [];
const add = (level, where, text, issue = number) =>
  findings.push({ level, issue, section: where, text });

const run = (cmd, args) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const git = (...a) => run("git", a);

const self = number === null ? null : (issues([number], world).get(number) ?? null);
if (bodyFile === null && self === null) {
  console.error(`spec-lint: #${number} does not exist`);
  process.exit(2);
}
const body = bodyFile === null ? self.body : readFileSync(bodyFile, "utf8");
const parsed = splitBody(body);
const isFeature = asFeature || /^\s*Request:/.test(body);
const isRefactor =
  !isFeature && (asRefactor || (self?.labels ?? []).some((l) => l.startsWith("refactor:")));

checkLeftovers();
checkFooter();
if (isFeature) lintFeature();
else if (isRefactor) lintRefactor();
else lintTask();

for (const f of findings.filter((x) => x.level === "B")) printFinding(f);
for (const f of findings.filter((x) => x.level === "N")) printFinding(f);
const blocking = findings.filter((f) => f.level === "B").length;
console.log(`spec-lint: ${blocking} blocking, ${findings.length - blocking} notes`);
process.exit(blocking > 0 ? 1 : 0);

function usage() {
  console.error(
    "usage: spec-lint.mjs [<issue>] [--feature | --refactor] [--body-file <f>] [--parent-file <f>] [--world <f>]",
  );
  process.exit(2);
}

function h3Within(name) {
  const parent = section(parsed, name, 2);
  if (parent === undefined) return [];
  const end = parent.at + parent.lines.length;
  return parsed.sections.filter((s) => s.level === 3 && s.at > parent.at && s.at <= end);
}

function checkOrder(found, expected, where, prefix) {
  const titles = found.map((s) => s.title);
  let last = -1;
  for (const name of expected) {
    const at = titles.indexOf(name);
    if (at === -1) {
      if (!OPTIONAL.has(name)) add("B", where, `\`${prefix} ${name}\` is missing; add it`);
    } else if (at < last) {
      add("B", where, `\`${prefix} ${name}\` is out of template order; move it`);
    } else {
      last = at;
    }
  }
  for (const t of titles.filter((x) => !expected.includes(x))) {
    add("N", where, `\`${prefix} ${t}\` is not a template section`);
  }
}

function templateComments() {
  const out = [];
  for (const name of [
    "task.md",
    "feature.md",
    "legacy-task.md",
    "legacy-feature.md",
    "refactor.md",
  ]) {
    const raw = readFileSync(join(ROOT, "docs", "internal", "templates", name), "utf8");
    for (const m of raw.matchAll(/<!--([\s\S]*?)-->/g)) out.push(squash(m[1]).slice(0, 40));
  }
  return out;
}

function checkTemplateComments() {
  const known = templateComments();
  for (const m of body.matchAll(/<!--([\s\S]*?)-->/g)) {
    const start = squash(m[1]).slice(0, 40);
    if (start !== "" && known.includes(start)) {
      add("B", "body", `template comment "${start}…" is still there; delete it`);
    }
  }
}

function checkLeftovers() {
  checkTemplateComments();
  const lines = prose(body.split("\n"));
  if (lines.some((l) => /#NNN\b/.test(l))) add("B", "body", "`#NNN` placeholder; name the issue");
  if (lines.some((l) => /^\s*[-*]\s+\.\.\.\s*$/.test(l))) {
    add("B", "body", "a `- ...` placeholder bullet; fill it in or delete it");
  }
  if (lines.some((l) => /^\s*\|/.test(l) && cells(l).every((c) => c === "..." || c === ""))) {
    add("B", "body", "a table row of `...` cells; fill it in or delete it");
  }
}

function checkFooter() {
  const last = body.replace(/\s+$/, "").split("\n").at(-1)?.trim() ?? "";
  if (!IS_FOOTER.test(last)) add("B", "body", "the last line is not `*Written by an agent.*`");
}

function lintRefactor() {
  checkOrder(
    parsed.sections.filter((s) => s.level === 2),
    REFACTOR_H2,
    "body",
    "##",
  );
  for (const name of REFACTOR_H2) {
    const s = section(parsed, name, 2);
    if (s !== undefined && text(s) === "") add("B", name, "empty; fill it in");
  }
}

function lintTask() {
  if (section(parsed, "Journey", 2)) {
    checkJourney(["Scope", "Journey", "Depends on", "Done when"], "Done when");
    checkPartOf();
    checkJourneyDependencies();
    checkCommands();
    checkHardware(null);
    return;
  }
  checkOrder(
    parsed.sections.filter((s) => s.level === 2),
    TASK_H2,
    "body",
    "##",
  );
  checkOrder(h3Within("Technical spec"), TASK_H3, "Technical spec", "###");
  checkPartOf();
  const sha = checkCommit("Technical spec", "Facts");
  checkFacts();
  for (const name of ["Facts", "Modules touched", "Rules in play"]) {
    checkPaths(section(parsed, name, 3), name, sha);
  }
  checkSearches(section(parsed, "Modules touched", 3), "Modules touched");
  checkModuleCount();
  checkTests(sha);
  checkHardware(sha);
  checkCommands();
  checkOwnBehaviours();
}

function checkPartOf() {
  const first = parsed.preamble.map((l) => l.trim()).find((l) => l !== "") ?? "";
  const m = /^Part of #(\d+)\.?$/.exec(first);
  if (m === null) {
    add("B", "body", "the first line is not `Part of #<feature>.`");
    return;
  }
  if (self === null) return;
  if (self.parent !== Number(m[1])) {
    const actual = self.parent === null ? "no parent" : `#${self.parent}`;
    add("B", "body", `\`Part of #${m[1]}\` but GitHub's parent is ${actual}; make them agree`);
  }
}

function canSplitReason() {
  return CANNOT_SPLIT.test(text(section(parsed, "Scope", 2)));
}

function checkCommit(name, where) {
  const m = /^Commit\b[^\n]*?\b([0-9a-f]{7,40})\b/m.exec(text(section(parsed, name, 2)));
  if (m === null) {
    add("B", where, "no `Commit <sha>.` line, so no path:line can be checked; add the commit read");
    return null;
  }
  try {
    return git("rev-parse", "--verify", "--quiet", `${m[1]}^{commit}`).trim();
  } catch {
    add("B", where, `commit ${m[1]} is not in this clone; fetch it, or cite one that is`);
    return null;
  }
}

function factRows() {
  const facts = section(parsed, "Facts", 3);
  if (facts === undefined) return [];
  return tables(facts.lines)
    .filter((t) => t.header[0] === "#")
    .flatMap((t) => t.rows)
    .filter((r) => /^F\d+$/.test(r[0]));
}

function checkSource(id, fact, source) {
  if (source === "" || source === "...") {
    add("B", "Facts", `${id} has no Source; cite the line or command it was read from`);
  } else if (/^(docs?|memory|to re-?check|tbd|todo)\.?$/i.test(source)) {
    add("B", "Facts", `${id}'s Source is "${source}", which is no source; cite the line read`);
  } else if (privateEvidence(source, true) !== null) {
    add("B", "Facts", `${id} cites \`${privateEvidence(source, true)}\`: ${PRIVATE_FIX}`);
  } else if (DOC_PATH.test(source) && !CODE_PATH.test(source) && /`/.test(fact)) {
    add("N", "Facts", `${id} names code but cites only docs; cite the code line`);
  }
}

function checkFacts() {
  const rows = factRows();
  const seen = new Set();
  let previous = 0;
  for (const row of rows) {
    const id = row[0];
    const n = Number(id.slice(1));
    if (seen.has(id)) add("B", "Facts", `${id} is used twice; renumber one`);
    else if (n < previous) add("N", "Facts", `${id} comes after F${previous}`);
    seen.add(id);
    previous = Math.max(previous, n);
    checkSource(id, row[1] ?? "", row.at(-1) ?? "");
  }
}

function tree(sha) {
  if (!trees.has(sha)) {
    trees.set(sha, new Set(git("ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean)));
  }
  return trees.get(sha);
}

function resolvePath(sha, path, named = new Set()) {
  const files = tree(sha);
  const clean = path.replace(/^\.\//, "");
  if (files.has(clean)) return [clean];
  const found = [...files].filter((f) => f.endsWith(`/${clean}`));
  const preferred = found.filter((f) => named.has(f));
  return preferred.length === 1 ? preferred : found;
}

function lineCount(sha, path) {
  const key = `${sha}:${path}`;
  if (!counts.has(key)) {
    const content = git("cat-file", "-p", key);
    counts.set(key, content.split("\n").length - (content.endsWith("\n") ? 1 : 0));
  }
  return counts.get(key);
}

function checkRef(where, sha, ref, named) {
  const shown = `${ref.path}:${ref.from}${ref.to === ref.from ? "" : `-${ref.to}`}`;
  if (ref.tool || ref.path.startsWith("node_modules/")) return;
  const found = resolvePath(sha, ref.path, named);
  if (found.length === 0) {
    add(
      "B",
      where,
      `\`${shown}\` is no file at ${sha.slice(0, 9)}; fix the path, or cite another tool as \`node_modules/<pkg>/...\` or \`v<version>:<path>\``,
    );
  } else if (found.length > 1) {
    add("N", where, `\`${shown}\` matches ${found.length} files; give the full path`);
  } else if (ref.to < ref.from || ref.to > lineCount(sha, found[0])) {
    add(
      "B",
      where,
      `\`${shown}\` is past the end of ${found[0]} (${lineCount(sha, found[0])} lines) at ${sha.slice(0, 9)}; fix the line`,
    );
  }
}

function checkPaths(s, name, sha) {
  if (s === undefined || sha === null) return;
  const named = namedPaths(s.lines);
  for (const ref of pathRefs(s.lines)) checkRef(name, sha, ref, named);
}

function checkSearches(s, name) {
  if (s !== undefined && !/\bsearch(es|ed)?\b/i.test(text(s))) {
    add("B", name, "no `Searches:` line; name the searches that found the list");
  }
}

function checkModuleCount() {
  const s = section(parsed, "Modules touched", 3);
  const modules = new Set([...text(s).matchAll(/\bsrc\/([\w-]+)\//g)].map((m) => m[1]));
  if (modules.size > 20 && !canSplitReason()) {
    add(
      "B",
      "Modules touched",
      `${modules.size} modules; split the task, or say under Scope why it cannot split`,
    );
  }
}

function eventNames() {
  const source = readFileSync(join(ROOT, "src", "bus", "index.ts"), "utf8");
  const map = /export interface EventMap \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  return new Set([...map.matchAll(/^ {2}"([a-z-]+\.[a-z-]+)":/gm)].map((m) => m[1]));
}

function existsAt(sha, path) {
  return resolvePath(sha ?? "HEAD", path).length > 0;
}

function checkSeam(s, sha) {
  const first = prose(s.lines).find((l) => l.trim() !== "") ?? "";
  if (first === "" || /^[-*] /.test(first)) {
    add("B", "Tests", "no seam line before the bullets; name the seam and a test file to model on");
    return;
  }
  const named = [...first.matchAll(/`([^`]+\.(?:test|spec)\.[a-z]+)(?::[\d-]+)?`/g)].map(
    (m) => m[1],
  );
  if (!named.some((p) => existsAt(sha, p))) {
    add(
      "B",
      "Tests",
      "the seam line names no test file that exists; name one to model the tests on",
    );
  }
}

function checkTests(sha) {
  const s = section(parsed, "Tests", 3);
  if (s === undefined) return;
  checkSeam(s, sha);
  const count = bullets(s.lines).length;
  if (canSplitReason()) return;
  if (count > 30)
    add("B", "Tests", `${count} lines; split the task, or say under Scope why it cannot split`);
  else if (count > 10) add("N", "Tests", `${count} lines, over about 10`);
}

function checkHardware(sha) {
  const done = section(parsed, "Done when", 2);
  if (done === undefined) return;
  const modules = text(section(parsed, "Modules touched", 3));
  for (const line of bullets(done.lines).filter((b) => HARDWARE.test(b))) {
    const named = [...line.matchAll(SLOW_TEST)].map((m) => m[0]);
    const short = line.length > 60 ? `${line.slice(0, 60)}…` : line;
    if (named.length === 0) {
      add(
        "B",
        "Done when",
        `"${short}" needs the slow lane but names no \`e2e/slow-*.test.ts\`; name it`,
      );
    } else if (!named.every((p) => existsAt(sha, p) || modules.includes(p))) {
      add(
        "B",
        "Done when",
        `"${short}" names a slow-lane test that does not exist and Modules touched does not add; fix the name`,
      );
    }
  }
}

function checkCommands() {
  const done = section(parsed, "Done when", 2);
  if (done === undefined) return;
  const known = toolchainCommands(
    readFileSync(join(ROOT, "docs", "internal", "agent-rules", "toolchain.md"), "utf8"),
    readFileSync(join(ROOT, ".agents", "skills", "write-tests", "SKILL.md"), "utf8"),
  );
  const named = text(done).matchAll(/`(pnpm [^`]+)`/g);
  for (const command of [...named].flatMap((m) => m[1].split("&&")).map((c) => c.trim())) {
    const fault = commandFault(command, known);
    if (fault !== null) {
      add(
        "B",
        "Done when",
        `\`${command}\` ${fault}; name a command from the write-tests skill's "Tests agents run"`,
      );
    }
  }
}

function checkOwnBehaviours() {
  if (number === null) return;
  const parentBody =
    parentFile !== null
      ? readFileSync(parentFile, "utf8")
      : self.parent === null
        ? null
        : (issues([self.parent], world).get(self.parent)?.body ?? null);
  if (parentBody === null) return;
  const parent = splitBody(parentBody);
  checkRows(designRows(parent));
  const rows = behaviourRows(parent);
  if (rows === null) return;
  checkTaskRows({ number, body }, rows);
}

function checkRows(design) {
  const s = section(parsed, "Rows", 3);
  if (s === undefined || design.length === 0) return;
  const named = new Set([...text(s).matchAll(/\b([BSIX]\d+)\b/g)].map((m) => m[1]));
  const known = new Set(design.map((r) => r.id));
  for (const id of named) {
    if (!known.has(id)) add("B", "Rows", `${id} is no row of the parent; fix the id`);
  }
  for (const row of design) {
    if (row.tasks.includes(number) && !named.has(row.id)) {
      add("B", "Rows", `the parent gives ${row.id} to this task; list it`);
    }
  }
}

function withoutFooter(s) {
  return text(s)
    .split("\n")
    .filter((line) => !IS_FOOTER.test(line.trim()))
    .join("\n")
    .trim();
}

// why: delivery schedules only parsed edges. Prose like "after #12" would start both tasks.
function checkJourneyDependencies() {
  const value = withoutFooter(section(parsed, "Depends on", 2));
  if (!value || /^none\.?$/i.test(value)) return;
  const edges = dependsLines(body);
  const lines = value.split("\n").filter((line) => /^\S/.test(line));
  if (!edges.length || edges.length !== lines.length || edges.some((e) => !BECAUSE.test(e.line)))
    add("B", "Depends on", "give one `- #<n> because: <reason>` per predecessor or `none`");
}

// why: a worked example replaces the design tables, but still needs runnable evidence and dependencies.
function checkJourney(names, outcome) {
  for (const name of names) {
    const parts = parsed.sections.filter((s) => s.level === 2 && s.title === name);
    const value = withoutFooter(parts[0]);
    const content = name === "Journey" ? value.split(/^### /m, 1)[0].trim() : value;
    if (parts.length !== 1 || !content) add("B", name, `give one nonempty ## ${name}`);
  }
  const lines = section(parsed, outcome, 2)?.lines ?? [];
  if (!bullets(lines).length) add("B", outcome, "give a bullet with an observable result");
}

function lintFeature() {
  const first = parsed.preamble.map((l) => l.trim()).find((l) => l !== "") ?? "";
  if (!/^Request: (#\d+|none)\b/.test(first)) {
    add("B", "body", "the first line is not `Request: #<n>` or `Request: none`");
  }
  if (section(parsed, "Journey", 2)) {
    checkJourney(
      ["Journey", "Out of scope", "Completion conditions", "Decisions", "Open questions"],
      "Completion conditions",
    );
    checkOpenQuestions();
    if (self) {
      const tasks = [...issues(self.subIssues, world).values()];
      checkGraph(tasks);
      checkProtocolPairs(tasks);
    }
    return;
  }
  checkOrder(
    parsed.sections.filter((s) => s.level === 2),
    FEATURE_H2,
    "body",
    "##",
  );
  checkDesign();
  for (const f of evidenceFindings(parsed)) add(f.level, f.section, f.text);
  if (lacksMermaid(section(parsed, "How it works for the user", 2))) {
    add("B", "How it works for the user", "no ```mermaid block; add the user's flow");
  }
  const wordsUsed = section(parsed, "Words used", 2);
  if (wordsUsed !== undefined && text(wordsUsed) === "") {
    add("B", "Words used", "empty; list the terms, or write `none`");
  }
  checkOpenQuestions();
  if (self === null) return;
  const subs = [...issues(self.subIssues, world).values()];
  checkBehaviours(subs);
  checkHandOffs(subs);
  const known = checkGraph(subs);
  checkEdgeReasons(subs, known);
  checkProtocolPairs(subs);
}

function checkIds(s, name, prefix) {
  const rows = tables(s.lines)
    .filter((t) => t.header[0] === "Id")
    .flatMap((t) => t.rows);
  if (rows.length === 0) {
    const empty = name === "Behaviours" ? "add the rows" : "add the rows, or write `none`";
    add("B", name, `no table with an \`Id\` column; ${empty}`);
  }
  const seen = new Set();
  for (const [id] of rows) {
    if (!new RegExp(`^${prefix}\\d+$`).test(id)) {
      add("B", name, `"${id}" is no id; number the rows ${prefix}1, ${prefix}2`);
    } else if (seen.has(id)) {
      add("B", name, `${id} is used twice; renumber one`);
    }
    seen.add(id);
  }
}

function checkInterfaces(s) {
  const t = text(s);
  if (/\bprotocol (version )?\d+|PROTOCOL_VERSION(_RANGE)?\b[^\n]*\d/i.test(t)) {
    add("B", "Interfaces", "names a protocol version; say `bumps the protocol by one`");
  }
  const events = eventNames();
  const named = [...t.matchAll(/`([a-z-]+\.[a-z-]+)`/g)].some((m) => events.has(m[1]));
  if (named && !/EVENTS\.md/.test(t)) {
    add("B", "Interfaces", "names an event but not its `EVENTS.md` entry; add it");
  }
}

function checkSchemaSteps() {
  const taken = new Map();
  for (const row of designRows(parsed).filter((r) => r.step !== null)) {
    if (/^(none|—|-)?$/i.test(bare(row.step))) continue;
    const m = SCHEMA_STEP.exec(bare(row.step));
    if (m === null) {
      add(
        "B",
        "Stored state",
        `${row.id}'s Schema step "${row.step}" is not \`<owner> +<n>\` or \`none\``,
      );
      continue;
    }
    const key = `${m[1]} +${m[2]}`;
    const first = taken.get(key);
    if (first === undefined) taken.set(key, row);
    else if (first.taskCell !== row.taskCell) {
      add(
        "B",
        "Stored state",
        `${first.id} and ${row.id} both take \`${key}\` in different tasks; give the later task the next step`,
      );
    }
  }
}

// why: Depends on is checked against these cells once the tasks exist, so a cell that names a
// module or "the CLI" instead of a task hides a hand-off.
function checkOwners() {
  const one = /^(T\d+|#\d+)$/;
  const some = /(?:\bT\d+|#\d+)\b/;
  for (const row of designRows(parsed).filter((r) => r.prefix === "S" || r.prefix === "I")) {
    if (!one.test(bare(row.taskCell))) {
      add(
        "B",
        row.name,
        `${row.id}'s Task cell "${row.taskCell}" is not one task; name the task that adds it`,
      );
    }
    if (!some.test(row.usedCell) && !/^(—|-|none)$/i.test(bare(row.usedCell))) {
      add(
        "B",
        row.name,
        `${row.id}'s Used by "${row.usedCell}" names no task; name the tasks, or write \`—\``,
      );
    }
  }
}

function checkDesign() {
  const sha = checkCommit("Existing code", "Existing code");
  for (const [name, prefix] of DESIGN) {
    const s = section(parsed, name, 2);
    if (s === undefined) continue;
    if (name !== "Behaviours") checkPaths(s, name, sha);
    if (name === "Existing code") checkSearches(s, name);
    if (name !== "Behaviours" && isNone(s)) continue;
    checkIds(s, name, prefix);
    if (name === "Interfaces") checkInterfaces(s);
  }
  checkSchemaSteps();
  checkOwners();
}

// why: a task that reads a row another task writes is built on that task's branch, so delivery
// must run it second; a missing Depends on runs the two at once.
function checkHandOffs(subs) {
  if (subs.length === 0) return;
  const byNumber = new Map(subs.map((t) => [t.number, t]));
  for (const row of designRows(parsed).filter((r) => r.prefix === "S" || r.prefix === "I")) {
    if (row.tasks.length !== 1 || !byNumber.has(row.tasks[0])) {
      add(
        "B",
        row.name,
        `${row.id}'s Task cell "${row.taskCell}" names no sub-issue; name the task`,
      );
      continue;
    }
    const [provider] = row.tasks;
    if (byNumber.get(provider).state !== "open") continue;
    for (const user of row.users.filter((u) => u !== provider && byNumber.has(u))) {
      if (!reaches(user, provider, byNumber)) {
        add(
          "B",
          "Depends on",
          `#${user} uses ${row.id}, which #${provider} provides, but does not depend on it; add #${provider}`,
          user,
        );
      }
    }
  }
}

function planned() {
  return self !== null && (self.labels.includes("feature:planned") || self.state === "closed");
}

function checkOpenQuestions() {
  const t = withoutFooter(section(parsed, "Open questions", 2));
  if (planned() && t.trim() !== "" && !/^none\.?$/i.test(t.trim())) {
    add(
      "B",
      "Open questions",
      "not empty on a planned feature; settle them, or move the feature back to feature:spec",
    );
  }
}

function behaviourRows(p) {
  const s = section(p, "Behaviours", 2);
  if (s === undefined) return null;
  const at = (t) => t.header.findIndex((h) => h.startsWith("Task"));
  const table = tables(s.lines).find((t) => t.header[0] === "Id" && at(t) !== -1);
  if (table === undefined) return null;
  return table.rows.map((r) => ({
    id: r[0],
    tasks: taskNumbers(r[at(table)]),
    cell: r[at(table)] ?? "",
  }));
}

function checkTestIds(task, own, lines) {
  const ids = own.map((r) => r.id);
  const named = lines.map((l) => /^(B\d+):/.exec(l)?.[1] ?? null);
  named.forEach((id, i) => {
    if (id === null) {
      add(
        "B",
        "Tests",
        `line ${i + 1} does not start with its Behaviours id, as in \`B3: ...\``,
        task.number,
      );
    } else if (!ids.includes(id)) {
      add(
        "B",
        "Tests",
        `line ${i + 1} names ${id}, which the parent does not give to #${task.number}`,
        task.number,
      );
    } else if (named.indexOf(id) !== i) {
      add("B", "Tests", `two lines for ${id}; one line per row`, task.number);
    }
  });
  for (const id of ids.filter((x) => !named.includes(x))) {
    add("B", "Behaviours", `#${task.number} has no Tests line for ${id}; add it`, task.number);
  }
}

function checkTaskRows(task, rows) {
  const tests = section(splitBody(task.body), "Tests", 3);
  if (tests === undefined) return;
  const own = rows.filter((r) => r.tasks.includes(task.number));
  checkTestIds(task, own, bullets(tests.lines));
}

// why: before the tasks are posted the Task cells hold `T1`, `T2`.
function namesSubIssues(row, numbers) {
  if (numbers.size === 0 && !planned() && row.tasks.length === 0) return /\bT\d+\b/.test(row.cell);
  return row.tasks.length > 0 && row.tasks.every((n) => numbers.has(n));
}

function checkBehaviours(subs) {
  const rows = behaviourRows(parsed);
  if (rows === null) {
    if (subs.length > 0) add("B", "Behaviours", "no Behaviours table with `Id` and `Task` columns");
    return;
  }
  const numbers = new Set(subs.map((t) => t.number));
  for (const row of rows.filter((r) => !namesSubIssues(r, numbers))) {
    add("B", "Behaviours", `a row's Task cell "${row.cell}" names no sub-issue; name one`);
  }
  for (const task of subs) {
    if (!rows.some((r) => r.tasks.includes(task.number))) {
      add("B", "Behaviours", `#${task.number} has no row; add its behaviours`);
    }
    checkTaskRows(task, rows);
  }
}

function checkGraph(tasks) {
  const deps = tasks.filter((t) => t.state === "open").flatMap((t) => dependsOn(t.body));
  const known = issues(deps, world);
  const result = graph(tasks, known);
  findings.push(...result.findings);
  if (result.chain !== null && tasks.length > 0) {
    add("N", "Depends on", `chain ${result.chain} of ${tasks.length} tasks`);
  }
  return known;
}

// why: delivery builds a task only after everything under its Depends on, so a line that no
// row and no shared file explains holds a task back for a reason nobody can check.
function checkEdgeReasons(subs, known) {
  const byNumber = new Map([...known, ...subs.map((t) => [t.number, t])]);
  const rows = designRows(parsed).filter((r) => r.prefix === "S" || r.prefix === "I");
  const files = (n) => touched(byNumber.get(n).body);
  const explained = (task, dep) =>
    BECAUSE.test(dep.line) ||
    rows.some((r) => r.tasks.includes(dep.number) && r.users.includes(task.number)) ||
    (bumps(task, parsed) && bumps(byNumber.get(dep.number), parsed)) ||
    files(task.number).length === 0 ||
    files(dep.number).length === 0 ||
    overlaps(files(task.number), files(dep.number));
  for (const task of subs.filter((t) => t.state === "open")) {
    const open = dependsLines(task.body).filter((d) => byNumber.get(d.number)?.state === "open");
    for (const dep of open.filter((d) => !explained(task, d))) {
      add(
        "B",
        "Depends on",
        `#${dep.number} provides no row #${task.number} uses and shares no file under Modules touched; add \`because: <symbol or file>\` to the line, or drop it`,
        task.number,
      );
    }
  }
}

function reaches(from, to, byNumber, seen = new Set()) {
  if (seen.has(from)) return false;
  seen.add(from);
  const deps = dependsOn(byNumber.get(from)?.body ?? "");
  return deps.includes(to) || deps.some((d) => reaches(d, to, byNumber, seen));
}

// why: every contract shape change moves the one protocol version (toolchain.md, Contract
// shapes), so of two tasks built side by side the second to merge fails the bump check.
function bumps(task, parent) {
  const journey = section(splitBody(task.body), "Journey", 2);
  if (journey) return BUMP.test(text(journey));
  return designRows(parent).some((r) => r.tasks.includes(task.number) && BUMP.test(r.text));
}

function checkProtocolPairs(subs) {
  const own = new Set(subs.map((t) => t.number));
  const mine = subs.filter((t) => t.state === "open" && bumps(t, parsed));
  if (mine.length === 0) return;
  const others = openTasks(world).filter((t) => !own.has(t.number) && t.parent !== null);
  const parents = issues(
    others.map((t) => t.parent),
    world,
  );
  const outside = others.filter(
    (t) =>
      !t.labels.includes("task:draft") && bumps(t, splitBody(parents.get(t.parent)?.body ?? "")),
  );
  const byNumber = new Map([...others, ...subs].map((t) => [t.number, t]));
  for (const task of mine) {
    const rivals = [...mine.filter((t) => t.number > task.number), ...outside];
    for (const rival of rivals) {
      if (reaches(task.number, rival.number, byNumber)) continue;
      if (reaches(rival.number, task.number, byNumber)) continue;
      add(
        "B",
        "Depends on",
        `#${task.number} and #${rival.number} both bump the protocol and neither depends on the other; put one under the other's Depends on`,
        task.number,
      );
    }
  }
}
