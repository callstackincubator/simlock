#!/usr/bin/env node
// Keeps work out of the main checkout of a clone that worktrees share (coding rule 4).
//
// On a machine that runs agents, every thread and every stage works in a worktree of one clone.
// The clone's own checkout is what they are copied from: `worktree.sh` clones its `node_modules`,
// Codex reads a worktree's hooks from it, and T3 Code pulls it. An edit or a commit there makes
// it differ from `origin/main` for every later worktree.
//
//   node .agents/scripts/main-checkout.mjs [<dir>]
//
// The pre-commit hook runs it (`lefthook.yml`), so it holds for every harness and for a person.
// It prints nothing and exits 0 when <dir> (default: the current folder) is in a worktree, or in
// a clone that has no worktree: a contributor's clone, a cloud session, CI. Otherwise it prints
// the refusal on stderr and exits 1. `edit-hook.mjs` refuses an agent's edit of a tracked file
// there with the same text, before the work is done.
//
// `SIMLOCK_MAIN_CHECKOUT=edit` in the environment turns both off, for the maintainer's own
// change to that checkout.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function git(dir, args) {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

// why: an edit may name a file in a folder that does not exist yet.
function existing(dir) {
  let at = dir;
  while (!fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
  return at;
}

// why: a clone nobody shares (a contributor's, a cloud session's, CI's) is edited in place, so
// only a main checkout that has worktrees counts; anything else answers null.
export function sharedMainCheckout(dir) {
  if (process.env.SIMLOCK_MAIN_CHECKOUT === "edit") return null;
  const at = existing(dir);
  if (at === null) return null;
  const found = git(at, [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
    "--show-toplevel",
  ]);
  if (found === null) return null;
  const [gitDir, commonDir, root] = found.split("\n");
  if (gitDir !== commonDir) return null;
  const listed = git(root, ["worktree", "list", "--porcelain"]) ?? "";
  // why: git keeps the entry of a worktree whose folder is gone until `git worktree prune`.
  const live = listed.split(/\n\n+/).filter((entry) => !/^prunable\b/m.test(entry));
  const worktrees = live.length - 1;
  return worktrees > 0 ? { root, worktrees } : null;
}

export function isTracked(root, file) {
  return git(root, ["ls-files", "--error-unmatch", "--", file]) !== null;
}

export function refusal(what, { root, worktrees }) {
  return (
    `Refused: ${what} in the main checkout (${root}), which ${worktrees} ` +
    `worktree${worktrees === 1 ? " copies" : "s copy"} from. Work in a worktree cut from ` +
    'origin/main: `dir=$(.agents/scripts/worktree.sh <type>/<slug>) && cd "$dir"`, or a new ' +
    "T3 Code thread on a new worktree, and make the change there."
  );
}

// why: started through a symlinked path, `argv[1]` is not the module's own path, and the check
// would be skipped without a word; imported under `node -e`, there is no `argv[1]` to resolve.
function startedAsScript() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  const shared = sharedMainCheckout(path.resolve(process.argv[2] ?? process.cwd()));
  if (shared !== null) {
    process.stderr.write(`${refusal("a commit", shared)}\n`);
    process.exit(1);
  }
}
