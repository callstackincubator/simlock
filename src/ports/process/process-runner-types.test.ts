import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(dirname(here)));
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { force: true, recursive: true });
});

describe("ProcessRunner's option types", () => {
  it("a spawn given timeoutMs does not compile, nor does a run without it; a run with it and a spawn without it do", () => {
    const cache = join(repoRoot, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    const folder = mkdtempSync(join(cache, "runner-types-"));
    folders.push(folder);
    const types = relative(folder, join(here, "process-runner-types.js")).replaceAll("\\", "/");
    writeFileSync(
      join(folder, "calls.ts"),
      [
        `import type { ProcessRunner } from "${types}";`,
        "declare const runner: ProcessRunner;",
        'runner.spawn("a", [], { timeoutMs: 1 });',
        'void runner.run("a", [], {});',
        'void runner.run("a", [], { timeoutMs: 1 });',
        'runner.spawn("a", [], { stdio: "ignore" });',
      ].join("\n"),
    );
    writeFileSync(
      join(folder, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { noEmit: true, rootDir: repoRoot },
        extends: join(repoRoot, "tsconfig.json"),
        files: ["calls.ts"],
        include: [],
      }),
    );

    const tsc = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const { stdout } = spawnSync(process.execPath, [tsc, "-p", folder, "--pretty", "false"], {
      encoding: "utf8",
    });

    expect(
      [...stdout.matchAll(/calls\.ts\((\d+),\d+\): error (TS\d+)/g)].map(
        ([, line, code]) => `line ${String(line)}: ${String(code)}`,
      ),
      stdout,
    ).toEqual(["line 3: TS2353", "line 4: TS2741"]);
  });
});
