import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { REPO_ROOT } from "../helpers/repo-root.js";

const execFileAsync = promisify(execFile);

export interface OldTree {
  readonly root: string;
  remove(): Promise<void>;
}

async function run(command: string, args: readonly string[], cwd: string): Promise<void> {
  try {
    await execFileAsync(command, args, {
      cwd,
      // why: an old release pins an old pnpm, and under corepack pnpm refuses a pin that is not its own version; the tree is built with this branch's pnpm instead. Turbo hands its tasks only the variables turbo.json lists, unless loose.
      env: {
        ...process.env,
        TURBO_TELEMETRY_DISABLED: "1",
        TURBO_ENV_MODE: "loose",
        pnpm_config_pm_on_fail: "ignore",
      },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error: unknown) {
    const failed = error as { stderr?: string; message: string };
    throw new Error(
      `${command} ${args.join(" ")} failed in ${cwd}: ${(failed.stderr ?? "").trim().slice(-2000) || failed.message}`,
      { cause: error },
    );
  }
}

/**
 * why: a worktree of `ref` beside this one, installed and built as CI builds this tree, so the old
 * release's daemon and fake driver run from their own `dist/`. `ref` is a tag in CI and any ref in a
 * maintainer's local run.
 */
export async function buildOldTree(ref: string): Promise<OldTree> {
  const parent = await mkdtemp(join(tmpdir(), "fleet-window-"));
  const root = join(parent, "tree");
  const tree: OldTree = {
    root,
    async remove() {
      await run("git", ["worktree", "remove", "--force", root], REPO_ROOT).catch(() => undefined);
      await rm(parent, { recursive: true, force: true });
    },
  };
  try {
    await run("git", ["worktree", "add", "--detach", root, ref], REPO_ROOT);
    await run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], root);
    await run("pnpm", ["run", "build"], root);
    await run("pnpm", ["run", "build:e2e"], root);
  } catch (error: unknown) {
    await tree.remove();
    throw error;
  }
  return tree;
}
