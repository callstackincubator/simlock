import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, scriptCommand, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "worktree.sh",
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "worktree-sh-")));
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, main);
  commit(main, "base");
  git(main, "push", "-q", "origin", "HEAD:main");
  git(main, "push", "-q", "origin", "HEAD:task/1");
  git(main, "fetch", "-q", "origin");
  const stage = join(main, ".claude", "worktrees", "agent-red");
  git(main, "worktree", "add", "-q", "--track", "-b", "task/1", stage, "origin/task/1");
  // why: the script prints the path git prints, which has "/" on every host and the long user name.
  return { root, origin, main, stage: stage.replaceAll("\\", "/") };
}

function runWith(env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): string {
  return execFileSync(...scriptCommand(SCRIPT, args), { cwd, encoding: "utf8", env })
    .trim()
    .split("\n")
    .at(-1)!;
}

// why: the script installs with the pnpm that package.json pins; this one only records the call.
function fakePnpm(root: string, main: string, record: string): NodeJS.ProcessEnv {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFakeCommand(
    bin,
    "pnpm",
    `#!/bin/sh\n[ "$1" = --version ] && { echo 1.2.3; exit 0; }\n{ pwd -W 2>/dev/null || pwd; } >> "${record}"\n`,
  );
  writeFileSync(
    join(main, "package.json"),
    JSON.stringify({ devEngines: { packageManager: { name: "pnpm", version: "1.2.3" } } }),
  );
  git(main, "add", "package.json");
  git(main, "commit", "-qm", "package.json");
  return { ...process.env, ...fakeCommandEnv(bin) };
}

describe("worktree.sh", () => {
  it("cuts a new branch from its base without tracking it, and a branch origin has tracking its own", () => {
    const { root, main } = fixture();
    const env = fakePnpm(root, main, join(root, "installs"));
    git(main, "push", "-q", "origin", "origin/main:refs/heads/task/3");
    const worktree = (branch: string) =>
      execFileSync(...scriptCommand(SCRIPT, [branch]), { cwd: main, encoding: "utf8", env }).trim();
    const upstream = (dir: string, branch: string) =>
      git(dir, "for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`);

    const cut = worktree("task/2");
    const resumed = worktree("task/3");

    expect(git(cut, "branch", "--show-current")).toBe("task/2");
    expect(git(cut, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "origin/main"));
    expect(upstream(cut, "task/2")).toBe("");
    expect(git(resumed, "branch", "--show-current")).toBe("task/3");
    expect(upstream(resumed, "task/3")).toBe("origin/task/3");
  });

  it("keeps a stage's local commits that origin lacks, and still hands that worktree back", () => {
    const { root, main, stage } = fixture();
    const env = fakePnpm(root, main, join(root, "installs"));
    const local = commit(stage, "audit");

    expect(runWith(env, main, "task/1")).toBe(stage);
    expect(git(stage, "rev-parse", "HEAD")).toBe(local);
  });
});
