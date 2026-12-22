#!/usr/bin/env node
// `node .agents/scripts/task-overlap.mjs <task> [--world <f>]`: whether a task changes a file
// another task waiting to be built also changes, with nothing ordering the two. The spec
// session runs it on each task beside spec-lint.mjs, before the task checker starts; no
// workflow runs it, since the answer changes whenever another feature's tasks do.
//
// It compares the files under the task's `### Modules touched` with those of every other open
// issue labelled `task:draft` or `task:ready`, of any feature, and prints one line per shared
// file:
//
//   B #<task> Modules touched: <file> is also in #<m>, and neither is under the other's Depends on
//
// then exits 1. With none it prints `overlap: none` and exits 0; 2 on a usage error or a task
// that does not exist.
//
// A file is a backticked path under Modules touched with a `/` and an extension; a directory or
// a glob is not compared, since it names no file the two could both change. A path may be the
// tail of the other's (`warm-pool/policy.ts`). The files every task adds a line to (REGISTRY in
// spec-lint-patterns.mjs: an `index.ts`, a module manual, the protocol file) are not compared. One task is under the other's Depends on when a chain of
// Depends on lines through open tasks leads from one to the other. To clear a line, add the
// other task to Depends on with `because: <symbol or file>`. Two tasks that only add to the
// file in different places may run at once: the line still prints, and the spec session names
// it when it sets the tasks ready.
//
// `--world <f>` reads the issues from a JSON file (see spec-body.mjs) instead of GitHub. The
// repo is GH_REPO, else the origin remote.
import { option } from "./cli-args.mjs";
import { dependsOn, issues, openTasks, readWorld } from "./spec-body.mjs";
import { overlaps, touched } from "./spec-lint-text.mjs";

const COMPARED = ["task:draft", "task:ready"];

const args = process.argv.slice(2);
if (!/^\d+$/.test(args[0] ?? "") || (args.includes("--world") && option("--world") === null)) {
  console.error("usage: task-overlap.mjs <task> [--world <f>]");
  process.exit(2);
}
const number = Number(args[0]);
const world = readWorld(option("--world"));
const self = issues([number], world).get(number);
if (self === undefined) {
  console.error(`task-overlap: #${number} does not exist`);
  process.exit(2);
}

const open = new Map(openTasks(world).map((t) => [t.number, t]));
open.set(number, self);
const others = [...open.values()].filter(
  (t) => t.number !== number && t.labels.some((l) => COMPARED.includes(l)),
);
const files = (task) => touched(task.body).filter((p) => /\.\w+$/.test(p));
const lines = [];
for (const file of files(self)) {
  for (const other of others) {
    if (!overlaps([file], files(other))) continue;
    if (reaches(number, other.number) || reaches(other.number, number)) continue;
    lines.push(
      `B #${number} Modules touched: ${file} is also in #${other.number}, and neither is under the other's Depends on`,
    );
  }
}
console.log(lines.length > 0 ? lines.join("\n") : "overlap: none");
process.exit(lines.length > 0 ? 1 : 0);

function reaches(from, to, seen = new Set()) {
  if (seen.has(from)) return false;
  seen.add(from);
  const deps = dependsOn(open.get(from)?.body ?? "");
  return deps.includes(to) || deps.some((d) => reaches(d, to, seen));
}
