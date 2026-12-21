import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "slow-lane-nightly.mjs",
);
// why: the nightly starts the lane script by path, which Windows cannot run without a shell.
const unix = it.skipIf(process.platform === "win32");
const SMOKE = "e2e/slow-android-smoke.test.ts";

function night() {
  const dir = mkdtempSync(join(tmpdir(), "slow-nightly-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const calls = join(dir, "gh-calls.txt");
  writeFileSync(calls, "");
  const env = {
    ...process.env,
    ...fakeCommandEnv(bin),
    SIMLOCK_SLOW_TOOLS: join(dir, "tools"),
    SIMLOCK_SLOW_LOCK: join(dir, "lane.lock"),
    SIMLOCK_DEVICE_HOST: "spare",
    SIMLOCK_SLOW_TMP: join(dir, "lane"),
  };
  const run = (cwd: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    return { ...result, stdout: result.stdout.replaceAll("\r\n", "\n") };
  };
  return { dir, bin, calls, env, run, known: join(dir, "tools", "nightly", "known.json") };
}

function repo(dir: string, files: Record<string, string>): string {
  const root = join(dir, "repo");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (path.endsWith(".sh")) chmodSync(join(root, path), 0o755);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

describe("slow-lane-nightly.mjs", () => {
  it("matches nightly journeys by stable identity after a rename and reports a lost pass", () => {
    const { dir, run } = night();
    const log = join(dir, "sample.log");
    const state = join(dir, "night.json");
    const record = (result: string, name: string) => {
      writeFileSync(
        log,
        `2026-11-29T02:10:00.000Z SLOW END ${result} 1s ${SMOKE} > [journey:android-lease] ${name}\n`,
      );
      writeFileSync(
        state,
        JSON.stringify({
          commit: "abc",
          files: [{ file: SMOKE, log, status: "exit 0" }],
          contract: { status: "passed", changed: [] },
        }),
      );
    };
    record("passed", "acquire");
    expect(run(dir, "report", state, "--accept").status).toBe(0);
    record("skipped", "acquire and release");
    expect(run(dir, "report", state).stdout).toContain("lost: android-lease skipped");
  });

  unix("start exits 75 and makes nothing when a slow-lane run holds the lane", () => {
    const { dir, run } = night();
    const root = repo(dir, {
      "scripts/slow-e2e.sh": "#!/bin/sh\necho 'running: pid 4242, log /tmp/x.log'\n",
    });

    const result = run(root, "start");

    expect([result.status, result.stderr]).toEqual([
      75,
      "busy: a slow-lane run holds the lane; the nightly run does not start\n",
    ]);
    expect(existsSync(join(dir, "tools"))).toBe(false);
  });
});
