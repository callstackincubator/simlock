import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "main-checkout.mjs",
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function clone(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "main-checkout-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

// why: a maintainer who exported the off switch would otherwise turn the refusal off here too.
function without(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { SIMLOCK_MAIN_CHECKOUT: _ambient, ...clean } = process.env;
  return { ...clean, ...extra };
}

function check(cwd: string, env: NodeJS.ProcessEnv = {}): { status: number | null; said: string } {
  const out = spawnSync("node", [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: without(env),
  });
  return { status: out.status, said: out.stderr };
}

describe("main-checkout.mjs", () => {
  it("passes a commit in a clone nobody shares, fails it in the main checkout once a worktree exists, passes it in that worktree, and passes it again once the worktree's folder is gone", () => {
    const repo = clone();
    expect(check(repo)).toEqual({ status: 0, said: "" });

    const tree = join(realpathSync.native(mkdtempSync(join(tmpdir(), "main-checkout-tree-"))), "t");
    git(repo, "worktree", "add", "-q", "-b", "task/1", tree);

    const refused = check(repo);
    expect(refused.status).toBe(1);
    expect(refused.said).toContain(".agents/scripts/worktree.sh");
    expect(refused.said).toContain("1 worktree");
    expect(check(tree)).toEqual({ status: 0, said: "" });
    expect(check(repo, { SIMLOCK_MAIN_CHECKOUT: "edit" })).toEqual({ status: 0, said: "" });

    rmSync(tree, { recursive: true, force: true });
    expect(check(repo)).toEqual({ status: 0, said: "" });
  });

  it("is imported by a process that has no script path, as a hook imports it, without running the commit check", () => {
    const repo = clone();
    git(repo, "worktree", "add", "-q", "-b", "task/1", join(`${repo}-tree`, "t"));
    const source = `const m = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)}); console.log(m.sharedMainCheckout(process.cwd()).worktrees);`;

    const out = spawnSync("node", ["--input-type=module", "-e", source], {
      cwd: repo,
      encoding: "utf8",
      env: without(),
    });

    expect({ status: out.status, printed: out.stdout.trim() }).toEqual({ status: 0, printed: "1" });
  });
});
