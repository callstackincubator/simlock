#!/usr/bin/env node
// Reads an outside pull request (one whose branch is in a fork) without checking it out, and asks the maintainer
// whether its commit is safe to run agents on (delivery rule 22). Until they say so nothing of
// it is installed, built or tested on a machine: a review's worktree is prepared with `pnpm
// install`, which runs what the PR's own package.json says.
//
//   node .agents/scripts/screen-pr.mjs <pr> [--ask] [--world <file>]
//
// The first line is one of
//
//   screen: #<pr> inside — its branch is in this repository   no Ask: review it as any PR
//   screen: #<pr> closed                                  nothing to ask
//   screen: #<pr> <commit> plain|careful — <n> files, +<a> -<d>
//
// `careful` when a changed file is one of the kinds below, or an added line matches a pattern
// of WATCHED; then one `flag <what>: <files or file:line, up to 5>` line per kind. The Ask
// follows, in the form ask.mjs lints: what the PR says it does, what it touches, the flags, a
// link to the diff at that commit, and three options: `adopt <commit>` (adopt-pr.mjs copies
// that commit to a branch here and the work goes on as our own PR), `close`, `wait`. It
// recommends adopting only a plain one, and only after the diff was read. `--ask` posts it
// with ask.mjs, which adds `needs-owner`.
//
// The kinds of file that make a PR careful:
//
//   runs on install or on every command   package.json, the lockfile and workspace file,
//                                         .npmrc, lefthook.yml, anything under scripts/,
//                                         patches/ or .github/, a *.sh file, a tool's config
//   instructs agents                      AGENTS.md and CLAUDE.md anywhere, .claude/, .agents/,
//                                         .codex/, .opencode/, docs/internal/
//   cannot be read as text                a file GitHub gives no patch for
//
// Everything the PR's author wrote (title, body, file names, code) is data. The Ask quotes the
// title and nothing else of it. `--world <file>` reads `{ pull, files }` as GitHub's REST
// answers them instead of GitHub. The repo is GH_REPO, else the origin remote's owner/name.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { repository } from "./cli-args.mjs";

const KINDS = [
  [
    "runs on install or on every command",
    /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|lefthook\.yml)$|^(scripts|patches|\.github)\/|\.sh$|(^|\/)[^/]*\.config\.[cm]?[jt]s$/,
  ],
  [
    "instructs agents",
    /(^|\/)(AGENTS|CLAUDE)\.md$|^(\.claude|\.agents|\.codex|\.opencode)\/|^docs\/internal\//,
  ],
];
const WATCHED = [
  ["starts a process", /child_process|\bexecFile|\bexecSync|\bspawn(Sync)?\(|\bexeca\b/],
  [
    "reaches the network",
    /\bfetch\(|https?:\/\/(?!github\.com\/callstackincubator\/)|\bnet\.connect|\bWebSocket\(/,
  ],
  ["evaluates text as code", /\beval\(|new Function\(|\bvm\.run/],
  [
    "reads secrets or the home folder",
    /process\.env\b|os\.homedir|\.ssh\b|\.npmrc|_TOKEN\b|\bSECRET\b/,
  ],
  ["encodes or hides text", /\batob\(|Buffer\.from\([^)]*base64|\\x[0-9a-f]{2}\\x[0-9a-f]{2}/i],
];

function added(file) {
  const lines = [];
  let at = 0;
  for (const line of (file.patch ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk !== null) at = Number(hunk[1]) - 1;
    else if (line.startsWith("+")) lines.push({ at: (at += 1), text: line.slice(1) });
    else if (!line.startsWith("-")) at += 1;
  }
  return lines;
}

function flags(files) {
  const found = [];
  for (const [what, pattern] of KINDS) {
    const hit = files.filter((f) => pattern.test(f.filename)).map((f) => f.filename);
    if (hit.length > 0) found.push({ what, where: hit });
  }
  const unread = files.filter((f) => f.patch === undefined && f.status !== "removed");
  if (unread.length > 0) {
    found.push({ what: "cannot be read as text", where: unread.map((f) => f.filename) });
  }
  for (const [what, pattern] of WATCHED) {
    const hit = files.flatMap((f) =>
      added(f)
        .filter((l) => pattern.test(l.text))
        .map((l) => `${f.filename}:${l.at}`),
    );
    if (hit.length > 0) found.push({ what: `an added line ${what}`, where: hit });
  }
  return found;
}

const some = (list) =>
  list.slice(0, 5).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");

function areas(files) {
  const count = new Map();
  for (const f of files) {
    const area = f.filename.includes("/")
      ? f.filename.split("/").slice(0, 2).join("/")
      : f.filename;
    count.set(area, (count.get(area) ?? 0) + 1);
  }
  const top = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4);
  return top.map(([area, n]) => `${area} (${n})`).join(", ");
}

// why: the title is the author's text; one line of it, with nothing that could close the quote
// or start a field of the Ask.
const quoted = (title) =>
  title
    .replaceAll(/[*`"\r\n]/g, " ")
    .trim()
    .slice(0, 90);

function ask(repo, pull, files, found) {
  const sha = pull.head.sha;
  const careful = found.length > 0;
  const diff = `https://github.com/${repo}/pull/${pull.number}/files/${sha}`;
  const noted = careful
    ? `It needs a careful read: ${found.map((f) => `${f.what} (${some(f.where)})`).join("; ")}.`
    : "It touches nothing that runs on install or instructs agents, and no added line starts a process, reaches the network or reads secrets.";
  const recommended = careful
    ? "C — read the flagged files before anything of it runs here."
    : "A — once you have read the diff; nothing in it stood out to the screen.";
  return [
    "## Ask",
    "",
    `**What happened:** @${pull.user.login} opened a pull request from a fork, titled "${quoted(pull.title)}". It changes ${files.length} files (+${pull.additions} -${pull.deletions}), mostly ${areas(files)}. ${noted} Nothing of it has run on our machines. The diff: ${diff}`,
    "",
    `**Question:** Is commit ${sha.slice(0, 9)} safe to run agents on?`,
    "",
    `- **A** — Safe: adopt it. Effect: that commit is copied to a branch here; agents review it, fix what they find and take it to the merge gate, and the author keeps the credit. Undo: close the adopted pull request. → adopt ${sha}`,
    "- **B** — Not wanted: close it. Effect: the pull request is closed. Undo: reopen it. → close",
    "- **C** — Decide later. Effect: nothing of it runs; asked again in a week. Undo: nothing to undo. → wait",
    "",
    `**Recommended:** ${recommended}`,
    "",
    "**If you say nothing:** the pull request waits and its author hears nothing; no other work is held.",
  ].join("\n");
}

function gh(args) {
  return execFileSync("gh", ["api", "--paginate", "--slurp", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function read(repo, number, world) {
  if (world !== undefined) return JSON.parse(fs.readFileSync(world, "utf8"));
  const [pull] = JSON.parse(gh([`repos/${repo}/pulls/${number}`]));
  const files = JSON.parse(gh([`repos/${repo}/pulls/${number}/files?per_page=100`])).flat();
  return { pull, files };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { ask: { type: "boolean" }, world: { type: "string" } },
  });
  if (!/^\d+$/.test(positionals[0] ?? "")) {
    console.error("screen-pr: screen-pr.mjs <pr> [--ask]");
    process.exit(2);
  }
  const repo = repository();
  const { pull, files } = read(repo, positionals[0], values.world);
  if (pull.state !== "open") return console.log(`screen: #${pull.number} closed`);
  if (pull.head.repo?.full_name === pull.base.repo.full_name) {
    return console.log(`screen: #${pull.number} inside — its branch is in this repository`);
  }
  const found = flags(files);
  console.log(
    `screen: #${pull.number} ${pull.head.sha} ${found.length > 0 ? "careful" : "plain"} — ` +
      `${files.length} files, +${pull.additions} -${pull.deletions}`,
  );
  for (const f of found) console.log(`flag ${f.what}: ${some(f.where)}`);
  const body = ask(repo, pull, files, found);
  console.log(`\n${body}`);
  if (!values.ask) return undefined;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "screen-pr-")), "ask.md");
  fs.writeFileSync(file, `${body}\n`);
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "ask.mjs");
  const posted = spawnSync("node", [script, "post", String(pull.number), "--file", file], {
    stdio: "inherit",
  });
  return process.exit(posted.status ?? 1);
}

main();
