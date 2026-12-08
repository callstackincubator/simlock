import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// why: `.bin/lefthook` is a shell shim that Windows cannot start without a shell; the package's own entry
// runs under node on every host.
const LEFTHOOK = join(ROOT, "node_modules", "lefthook", "bin", "index.js");

// why: the scratch repo gets the commit hook's `tests` step from lefthook.yml with its command swapped for one that
// records the files the step was handed, so the glob and the file's top-level `glob_matcher` are the real ones and nothing is linted.
function filesHandedToTests(staged: string[]): string[] {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) delete process.env[name];
  }
  const repo = mkdtempSync(join(tmpdir(), "commit-hook-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q", "-b", "task/7");
  for (const path of staged) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "export const x = 1;\n");
  }
  git("add", "-A");
  const real = readFileSync(join(ROOT, "lefthook.yml"), "utf8");
  const block = /^ {4}tests:\n(?: {5,}.*\n|\s*\n)*/m.exec(real)?.[0];
  const seen = join(repo, "seen.txt");
  const step = (block ?? "").replace(
    /^( {6})run:.*$/m,
    `$1run: node -e "require('fs').appendFileSync('seen.txt', process.argv.slice(1).join('\\\\n') + '\\\\n')" {staged_files}`,
  );
  const settings = /^glob_matcher:.*\n/m.exec(real)?.[0] ?? "";
  writeFileSync(join(repo, "lefthook.yml"), `${settings}pre-commit:\n  commands:\n${step}`);
  const { LEFTHOOK: _off, LEFTHOOK_EXCLUDE: _excluded, ...env } = process.env;
  spawnSync(
    process.execPath,
    [LEFTHOOK, "run", "pre-commit", "--force", "--no-auto-install", "--no-tty"],
    {
      cwd: repo,
      env,
      encoding: "utf8",
    },
  );
  return existsSync(seen) ? readFileSync(seen, "utf8").split("\n").filter(Boolean).sort() : [];
}

describe("the commit hook's tests step", () => {
  it("is handed a contract file in a family folder as it is one directly in src/contract/", () => {
    const staged = [
      "src/contract/x.ts",
      "src/contract/leases/y.ts",
      "src/contract/a/b/z.ts",
      "src/other/w.ts",
    ];

    expect(filesHandedToTests(staged)).toEqual([
      "src/contract/a/b/z.ts",
      "src/contract/leases/y.ts",
      "src/contract/x.ts",
    ]);
  });
});
