import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { removeDirectory } from "./remove-directory.js";
import { VITEST, colorEnv } from "./vitest-run.js";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "real-processes.ts");

// why: stands for product code: a file that is no test and starts a process when called.
const PRODUCT = [
  'import { execFileSync } from "node:child_process";',
  "export function hostVersion(): string {",
  '  return execFileSync(process.execPath, ["-e", "process.stdout.write(\'1\')"], { encoding: "utf8" });',
  "}",
  "",
].join("\n");

const swallowing = (name: string, before: string) =>
  [
    'import { expect, it } from "vitest";',
    'import { hostVersion } from "./product.js";',
    before,
    `it("${name}", () => {`,
    '  let version = "fallback";',
    "  try {",
    "    version = hostVersion();",
    "  } catch {}",
    '  expect(typeof version).toBe("string");',
    "});",
    "",
  ].join("\n");

const FILES = {
  "product.ts": PRODUCT,
  "stray.test.ts": swallowing("stray", ""),
  "asks.test.ts": swallowing(
    "asks",
    `import { allowRealProcesses } from ${JSON.stringify(GUARD)};\nallowRealProcesses();`,
  ),
  "own.test.ts": [
    'import { spawnSync } from "node:child_process";',
    'import { expect, it } from "vitest";',
    'it("own", () => {',
    '  expect(spawnSync(process.execPath, ["-e", ""]).status).toBe(0);',
    "});",
    "",
  ].join("\n"),
  // why: a test helper that starts a process for its test, whose file names no `node:child_process`, so only the guard's test-code rule lets it through.
  "test-spawn.ts": [
    'import { spawnSync } from "node:child_process";',
    'export const spawnNode = (): number | null => spawnSync(process.execPath, ["-e", ""]).status;',
    "",
  ].join("\n"),
  "helper.test.ts": [
    'import { expect, it } from "vitest";',
    'import { spawnNode } from "./test-spawn.js";',
    'it("helper", () => {',
    "  expect(spawnNode()).toBe(0);",
    "});",
    "",
  ].join("\n"),
};

describe("the real-process guard of the unit lane", () => {
  it("fails, by name, a test in which product code starts a process the test file did not ask for, even when the caller swallows the refusal; a file that asks, and test code that starts one itself (a test helper's included), pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "real-processes-"));
    try {
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      writeFileSync(
        join(dir, "vitest.config.js"),
        `export default { test: { include: ["*.test.ts"], setupFiles: [${JSON.stringify(GUARD)}] } };`,
      );
      for (const [name, text] of Object.entries(FILES)) writeFileSync(join(dir, name), text);

      const output = join(dir, "report.json");
      spawnSync(process.execPath, [VITEST, "run", "--reporter=json", `--outputFile=${output}`], {
        cwd: dir,
        encoding: "utf8",
        env: colorEnv(false),
        timeout: 60_000,
      });
      const report = JSON.parse(readFileSync(output, "utf8")) as {
        testResults: {
          assertionResults: { failureMessages: string[]; status: string; title: string }[];
        }[];
      };
      const outcomes = Object.fromEntries(
        report.testResults
          .flatMap((file) => file.assertionResults)
          .map((test) => [test.title, test]),
      );

      expect({
        asks: outcomes["asks"]?.status,
        helper: outcomes["helper"]?.status,
        own: outcomes["own"]?.status,
        stray: outcomes["stray"]?.status,
      }).toEqual({ asks: "passed", helper: "passed", own: "passed", stray: "failed" });
      expect(outcomes["stray"]?.failureMessages.join("\n")).toContain(
        "which does not ask for one. A daemon a test starts takes `...hostFakes()`",
      );
    } finally {
      await removeDirectory(dir);
    }
  });
});
