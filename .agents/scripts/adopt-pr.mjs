#!/usr/bin/env node
// Copies the commit of an outside pull request that the maintainer called safe to a branch of
// this repository and opens our own PR from it, so the work goes on under the usual rules: a
// worktree, the reviews, the merge gate (delivery rule 22). Nothing is checked out or run
// here; the commit goes from GitHub to GitHub.
//
//   node .agents/scripts/adopt-pr.mjs <pr> <commit> [--dry-run]
//
// It refuses, with one `not adopted: <why>` line and exit 1, unless all of these hold:
//
//   - agents are not paused (paused.mjs);
//   - the PR is open and its head is exactly <commit>, the full 40 characters. A push after
//     the maintainer's answer is code nobody called safe: screen-pr.mjs asks again;
//   - a `## Answer` comment on the PR ends an option with `→ adopt <commit>`: the answer
//     ask.mjs recorded for the Ask screen-pr.mjs wrote.
//
// Then it fetches `pull/<pr>/head`, checks that it is <commit>, pushes it as `adopt/<pr>`,
// opens a draft PR onto the outside PR's base with the same title, and comments on the outside
// PR where the work continues. The author's commits are kept as they are, so the credit is
// theirs. A branch `adopt/<pr>` that already holds <commit> and has an open PR is reported, not
// made again. It prints `adopted: #<pr> as #<new> on adopt/<pr>`.
//
// `--dry-run` checks and prints `would adopt: #<pr> <commit> as adopt/<pr>`, and writes
// nothing. The repo is GH_REPO, else the origin remote's owner/name.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

import { repository } from "./cli-args.mjs";
import { stopWhenPaused } from "./paused.mjs";

const FOOTER = "_Written by an agent._";

function refuse(why) {
  console.log(`not adopted: ${why}`);
  process.exit(1);
}

const run = (command, args, input) =>
  execFileSync(command, args, {
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();

const api = (...args) => JSON.parse(run("gh", ["api", ...args]));

function approved(comments, commit) {
  return comments.some(
    (c) => /^## Answer\b/.test(c.body ?? "") && c.body.includes(`→ adopt ${commit}`),
  );
}

function body(pull, commit) {
  return [
    `Adopts #${pull.number} by @${pull.user.login} at ${commit}, which the maintainer called safe to run agents on (delivery rule 22). The commits are the author's, unchanged; fixes from the review come on top.`,
    "",
    "## Request",
    "",
    `> ${pull.title.replaceAll(/[\r\n]/g, " ")}`,
    "",
    FOOTER,
  ].join("\n");
}

// why: every reason to refuse is checked before anything is fetched or pushed.
function checked(repo, number, commit) {
  const pull = api(`repos/${repo}/pulls/${number}`);
  if (pull.state !== "open") refuse(`#${number} is ${pull.state}`);
  if (pull.head.sha !== commit) {
    refuse(
      `#${number} is at ${pull.head.sha} now, not the commit the maintainer answered about. ` +
        `Screen it again: node .agents/scripts/screen-pr.mjs ${number} --ask`,
    );
  }
  const comments = api("--paginate", "--slurp", `repos/${repo}/issues/${number}/comments`).flat();
  if (!approved(comments, commit)) {
    refuse(`no "## Answer" on #${number} says adopt ${commit}. Only the maintainer's answer does.`);
  }
  return pull;
}

const send = (at, payload) =>
  JSON.parse(run("gh", ["api", "-X", "POST", at, "--input", "-"], JSON.stringify(payload)));

function publish(repo, pull, commit, branch) {
  run("git", ["fetch", "-q", "origin", `pull/${pull.number}/head`]);
  const fetched = run("git", ["rev-parse", "FETCH_HEAD"]);
  if (fetched !== commit) refuse(`pull/${pull.number}/head fetched as ${fetched}, not ${commit}`);
  run("git", ["push", "-q", "origin", `${commit}:refs/heads/${branch}`]);
  const head = `head=${repo.split("/")[0]}:${branch}`;
  const [open] = api("-X", "GET", `repos/${repo}/pulls`, "-f", head, "-f", "state=open");
  if (open !== undefined) return open;
  const ours = send(`repos/${repo}/pulls`, {
    title: pull.title,
    head: branch,
    base: pull.base.ref,
    draft: true,
    body: body(pull, commit),
  });
  const note = `Thank you. The maintainer looked at ${commit.slice(0, 9)} and the work continues in #${ours.number}, with your commits kept as they are. This pull request closes when that one merges.\n\n${FOOTER}`;
  send(`repos/${repo}/issues/${pull.number}/comments`, { body: note });
  return ours;
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "dry-run": { type: "boolean" } },
  });
  const [number, commit] = positionals;
  if (!/^\d+$/.test(number ?? "") || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
    console.error("adopt-pr: adopt-pr.mjs <pr> <full commit> [--dry-run]");
    process.exit(2);
  }
  const repo = repository();
  stopWhenPaused(repo, "not adopted:");
  const pull = checked(repo, number, commit);
  const branch = `adopt/${number}`;
  if (values["dry-run"]) return console.log(`would adopt: #${number} ${commit} as ${branch}`);
  const ours = publish(repo, pull, commit, branch);
  return console.log(`adopted: #${number} as #${ours.number} on ${branch}`);
}

main();
