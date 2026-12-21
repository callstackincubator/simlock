// What `spec-lint.mjs` and `runnable.mjs` share: reading a feature or task body as GitHub holds
// it, splitting it by heading, and walking the Depends on graph of a feature's tasks.
//
// `node .agents/scripts/spec-body.mjs task-skeleton <feature> <task> [--world <f>]` prints the
// legacy task template with what the feature's design tables already say filled in. <task> is the
// name the Task cells use: `T2` before the task is posted, its issue number after. Filled in:
// `Part of`, Rows (each row whose Task cell names the task, and each Existing code row whose
// Handled by names the task or one of its rows, or every one when the feature has one task),
// one Tests line per Behaviours row, and Depends on (the task of each Stored state or
// Interfaces row whose Used by names the task). Exit 1 when no Behaviours row names the task,
// 2 on a usage error.
//
// `openTasks(world)` is every open issue with a `task:` label, of any feature.
//
// An issue is `{ number, state, labels, assignees, parent, body, subIssues, prs }`: `state` is
// `open` or `closed`, `labels` and `assignees` are names, `parent` a number or null, `subIssues`
// numbers, `prs` the open PRs that close it as `{ number, draft }`. `issues(numbers, world)`
// reads them through one GraphQL query, or from `world` (the `--world <file>` JSON, `{ "<n>":
// issue }`) without touching GitHub; a number GitHub does not know is absent from the result.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DESIGN, ROOT } from "./spec-lint-patterns.mjs";

export const IS_FOOTER = /^[*_]Written by an agent\.[*_]$/;

const run = (cmd, args) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

export function readWorld(path) {
  return path === null ? null : JSON.parse(readFileSync(path, "utf8"));
}

function nwo() {
  return (
    process.env.GH_REPO ??
    run("git", ["remote", "get-url", "origin"])
      .trim()
      .replace(/\.git$/, "")
      .replace(/.*[/:]([^/:]+\/[^/]+)$/, "$1")
  );
}

const FIELDS = `number state body
  labels(first:20){nodes{name}} assignees(first:5){nodes{login}} parent{number}
  subIssues(first:50){nodes{number}}
  closedByPullRequestsReferences(first:10, includeClosedPrs:false){nodes{number isDraft state}}`;

function fromGraphql(node) {
  return {
    number: node.number,
    state: node.state.toLowerCase(),
    body: node.body ?? "",
    labels: node.labels.nodes.map((l) => l.name),
    assignees: node.assignees.nodes.map((a) => a.login),
    parent: node.parent?.number ?? null,
    subIssues: node.subIssues.nodes.map((s) => s.number),
    prs: node.closedByPullRequestsReferences.nodes
      .filter((p) => p.state === "OPEN")
      .map((p) => ({ number: p.number, draft: p.isDraft })),
  };
}

const BLANK = {
  state: "open",
  body: "",
  labels: [],
  assignees: [],
  parent: null,
  subIssues: [],
  prs: [],
};

function normalise(n, raw) {
  return { ...BLANK, ...raw, number: n };
}

export function issues(numbers, world) {
  const wanted = [...new Set(numbers)];
  if (world !== null) return fromWorld(wanted, world);
  return wanted.length === 0 ? new Map() : fromGitHub(wanted);
}

function fromWorld(wanted, world) {
  const found = new Map();
  for (const n of wanted) if (world[n] !== undefined) found.set(n, normalise(n, world[n]));
  return found;
}

function graphql(query) {
  try {
    return run("gh", ["api", "graphql", "-f", `query=${query}`]);
  } catch (error) {
    // why: GraphQL answers a number it cannot resolve with an error beside the data, and gh then
    // exits 1 with the whole reply on stdout; the other aliases are still good.
    if (!error.stdout) throw error;
    return error.stdout;
  }
}

function fromGitHub(wanted) {
  const [owner, repo] = nwo().split("/");
  const aliases = wanted.map((n) => `i${n}: issue(number:${n}){ ${FIELDS} }`).join("\n");
  const reply = JSON.parse(
    graphql(`query{ repository(owner:"${owner}",name:"${repo}"){ ${aliases} } }`),
  );
  const data = reply.data?.repository ?? {};
  const found = new Map();
  for (const n of wanted) if (data[`i${n}`]) found.set(n, fromGraphql(data[`i${n}`]));
  return found;
}

const isOpenTask = (i) => i.state === "open" && i.labels.some((l) => l.startsWith("task:"));

export function openTasks(world) {
  if (world !== null) {
    return Object.keys(world)
      .map((n) => normalise(Number(n), world[n]))
      .filter(isOpenTask);
  }
  const [owner, repo] = nwo().split("/");
  const labels = '["task:draft","task:ready","task:blocked"]';
  const found = [];
  for (let after = null; ;) {
    const page = JSON.parse(
      graphql(`query{ repository(owner:"${owner}",name:"${repo}"){
        issues(first:100, states:OPEN, labels:${labels}${after === null ? "" : `, after:"${after}"`}){
          pageInfo{ hasNextPage endCursor } nodes{ ${FIELDS} } } } }`),
    ).data?.repository?.issues;
    if (page === undefined) throw new Error("spec-body: GitHub did not list the open tasks");
    found.push(...page.nodes.map(fromGraphql));
    if (!page.pageInfo.hasNextPage) return found;
    after = page.pageInfo.endCursor;
  }
}

export function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, "");
}

export function splitBody(body) {
  const lines = body.replace(/\r/g, "").split("\n");
  const heads = [];
  let fence = false;
  lines.forEach((line, at) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{2,4})\s+(.*\S)\s*$/.exec(line);
    if (h !== null) heads.push({ level: h[1].length, title: h[2], at });
  });
  const sections = heads.map((h, i) => {
    const next = heads.slice(i + 1).find((o) => o.level <= h.level);
    return { ...h, lines: lines.slice(h.at + 1, next === undefined ? lines.length : next.at) };
  });
  return { lines, preamble: lines.slice(0, heads[0]?.at ?? lines.length), sections };
}

export function section(parsed, title, level) {
  return parsed.sections.find(
    (s) => s.title === title && (level === undefined || s.level === level),
  );
}

export function prose(lines) {
  let fence = false;
  return stripComments(lines.join("\n"))
    .split("\n")
    .filter((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        return false;
      }
      return !fence;
    });
}

export function bullets(lines) {
  const out = [];
  for (const line of prose(lines)) {
    if (/^[-*] /.test(line)) out.push(line.slice(2).trim());
    else if (/^\s+\S/.test(line) && out.length > 0 && !/^\s+[-*] /.test(line)) {
      out[out.length - 1] += ` ${line.trim()}`;
    }
  }
  return out;
}

export function cells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
}

export function tables(lines) {
  const out = [];
  let current = null;
  for (const line of prose(lines)) {
    if (!/^\s*\|/.test(line)) {
      current = null;
      continue;
    }
    if (current === null) {
      current = { header: cells(line), rows: [] };
      out.push(current);
    } else if (!/^\s*\|[\s:|-]+\|\s*$/.test(line)) {
      current.rows.push(cells(line));
    }
  }
  return out;
}

export function dependsLines(body) {
  const s = section(splitBody(body), "Depends on", 2);
  if (s === undefined) return [];
  return bullets(s.lines)
    .map((line) => ({ line, number: Number(/^#(\d+)\b/.exec(line)?.[1]) }))
    .filter((d) => !Number.isNaN(d.number));
}

export function dependsOn(body) {
  return dependsLines(body).map((d) => d.number);
}

const finding = (level, issue, text) => ({ level, issue, section: "Depends on", text });

function outsideFinding(task, dep, target, subs) {
  if (target === undefined) return finding("B", task, `#${dep} does not exist; fix the line`);
  if (subs.has(dep)) return null;
  if (target.state === "closed") {
    return finding("N", task, `#${dep} is closed, so the line orders nothing; drop it`);
  }
  const parent = target.parent === null ? "no feature" : `feature #${target.parent}`;
  return finding("N", task, `depends-outside #${dep} (open, ${parent})`);
}

function duplicateFindings(task, deps) {
  return deps
    .filter((d, i) => deps.indexOf(d) !== i)
    .map((d) => finding("N", task, `#${d} is listed twice`));
}

function longest(task, edges, memo, path) {
  if (path.includes(task)) return { cycle: [...path.slice(path.indexOf(task)), task] };
  if (memo.has(task)) return memo.get(task);
  let best = { length: 1 };
  for (const dep of edges.get(task) ?? []) {
    const sub = longest(dep, edges, memo, [...path, task]);
    if (sub.cycle) return sub;
    if (sub.length + 1 > best.length) best = { length: sub.length + 1 };
  }
  memo.set(task, best);
  return best;
}

export function graph(tasks, known) {
  const subs = new Set(tasks.map((t) => t.number));
  const edges = new Map();
  const findings = [];
  for (const task of tasks) {
    const deps = dependsOn(task.body);
    edges.set(
      task.number,
      [...new Set(deps)].filter((d) => subs.has(d)),
    );
    if (task.state !== "open") continue;
    findings.push(...duplicateFindings(task.number, deps));
    for (const dep of new Set(deps)) {
      const f = outsideFinding(task.number, dep, known.get(dep), subs);
      if (f !== null) findings.push(f);
    }
  }
  const memo = new Map();
  let chain = 0;
  for (const task of tasks) {
    const result = longest(task.number, edges, memo, []);
    if (result.cycle) {
      const loop = result.cycle.map((n) => `#${n}`).join(" → ");
      findings.push(finding("B", task.number, `a cycle: ${loop}; drop one of its lines`));
      return { findings, chain: null, cycle: result.cycle, edges };
    }
    chain = Math.max(chain, result.length);
  }
  return { findings, chain, cycle: null, edges };
}

export function printFinding(f) {
  console.log(`${f.level} ${f.issue ?? "-"} ${f.section}: ${f.text}`);
}

export function taskNumbers(cell) {
  return [...(cell ?? "").matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

export function designRows(p) {
  const out = [];
  for (const [name, prefix] of DESIGN) {
    const s = section(p, name, 2);
    for (const table of s === undefined ? [] : tables(s.lines)) {
      if (table.header[0] !== "Id") continue;
      const at = (start) => table.header.findIndex((h) => h.startsWith(start));
      for (const row of table.rows) {
        out.push({
          id: row[0],
          name,
          prefix,
          taskCell: row[at("Task")] ?? "",
          tasks: taskNumbers(row[at("Task")]),
          users: taskNumbers(row[at("Used by")]),
          usedCell: row[at("Used by")] ?? "",
          step: row[at("Schema step")] ?? null,
          handledCell: row[at("Handled by")] ?? "",
          text: row.join(" | "),
          line: [row[at("Behaviour")], row[at("Cases")]].filter(Boolean).join(": "),
        });
      }
    }
  }
  return out;
}

const names = (cell, task) => new RegExp(`(?<![\\w#])${task}(?!\\d)`).test(cell);

function skeletonParts(rows, task) {
  const own = rows.filter((r) => names(r.taskCell, task));
  const ids = new Set(own.map((r) => r.id));
  const alone = own.length === rows.filter((r) => r.prefix !== "X").length;
  const handles = (r) =>
    alone ||
    names(r.handledCell, task) ||
    (r.handledCell.match(/\b[BSI]\d+\b/g) ?? []).some((id) => ids.has(id));
  const mine = [...own, ...rows.filter((r) => r.prefix === "X" && handles(r))];
  const providers = rows
    .filter((r) => "SI".includes(r.prefix) && names(r.usedCell, task) && !ids.has(r.id))
    .map((r) => r.taskCell.replaceAll("`", "").trim());
  return {
    rows: DESIGN.map(([name, prefix]) => [name, mine.filter((r) => r.prefix === prefix)])
      .filter(([, list]) => list.length > 0)
      .map(([name, list]) => `- ${name}: ${list.map((r) => r.id).join(", ")}`),
    tests: own
      .filter((r) => r.prefix === "B")
      .map((r) => `- ${r.id}: ${r.line.replaceAll("\\|", "|")}`),
    depends: [...new Set(providers)].map((t) => `- ${t}`),
  };
}

export function taskSkeleton(feature, task) {
  const parts = skeletonParts(designRows(splitBody(feature.body)), task);
  if (parts.tests.length === 0) return null;
  const template = readFileSync(
    join(ROOT, "docs", "internal", "templates", "legacy-task.md"),
    "utf8",
  );
  const fill = (text, pattern, lines) => {
    if (!pattern.test(text)) throw new Error(`legacy-task.md no longer matches ${pattern}`);
    return text.replace(pattern, (_all, head) => `${head}${lines.join("\n")}`);
  };
  let out = template.replace(/\r/g, "").replace(/^<!--[\s\S]*?-->\n+/, "");
  out = fill(out, /(Part of )#NNN\./, [`#${feature.number}.`]);
  out = fill(out, /(### Rows\n\n)<!--[\s\S]*?-->/, parts.rows);
  out = fill(out, /(### Tests\n\n<!--[\s\S]*?-->\n\n)- \.\.\./, parts.tests);
  return fill(out, /(## Depends on\n\n)<!--[\s\S]*?-->\n\n- #NNN\n/, [
    ...parts.depends,
    ...(parts.depends.length > 0 ? [""] : []),
  ]);
}

function skeletonArgs(argv) {
  const at = argv.indexOf("--world");
  const worldFile = at === -1 ? null : argv.splice(at, 2)[1];
  const [command, number = "", name = ""] = argv;
  const task = /^\d+$/.test(name) ? `#${name}` : name;
  const ok = command === "task-skeleton" && /^\d+$/.test(number) && /^(T|#)\d+$/.test(task);
  if (!ok || worldFile === undefined) return null;
  return { number: Number(number), task, world: readWorld(worldFile) };
}

function main(argv) {
  const args = skeletonArgs(argv);
  if (args === null) {
    console.error("usage: spec-body.mjs task-skeleton <feature> <T<n> | issue> [--world <f>]");
    return 2;
  }
  const feature = issues([args.number], args.world).get(args.number);
  const out = feature === undefined ? null : taskSkeleton(feature, args.task);
  if (out === null) {
    console.error(
      `spec-body: no Behaviours row of #${args.number} names ${args.task}; name it in a Task cell`,
    );
    return 1;
  }
  process.stdout.write(out);
  return 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
