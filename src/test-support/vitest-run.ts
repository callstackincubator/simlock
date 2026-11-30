import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VITEST = join(ROOT, "node_modules", "vitest", "vitest.mjs");
export const PROGRESS_REPORTER = join(ROOT, "e2e", "progress-reporter.ts");

/**
 * why: a reader of lane logs must be checked against what vitest really prints, not a line
 * written by hand. This runs `files` as the lane runs its tests (a project named `e2e`, no file
 * parallelism, the default and the progress reporters, output to a file, not a terminal) and
 * returns the log text and the exit code.
 */
export function laneVitestRun(
  files: Record<string, string>,
  { color = false }: { color?: boolean } = {},
): {
  dir: string;
  log: string;
  exit: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "lane-vitest-"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(dir, "vitest.config.js"),
    'export default { test: { projects: [{ test: { name: "e2e", include: ["e2e/**/*.test.ts"] } }] } };',
  );
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const ran = spawnSync(
    process.execPath,
    [
      VITEST,
      "run",
      "--project",
      "e2e",
      "--no-file-parallelism",
      "--reporter=default",
      `--reporter=${PROGRESS_REPORTER}`,
    ],
    { cwd: dir, encoding: "utf8", timeout: 60_000, env: colorEnv(color) },
  );
  return { dir, log: `${ran.stdout}${ran.stderr}`, exit: String(ran.status) };
}

// why: the lane's logs carry no color: an agent starts it on a Mac, output to a file. A test's
// environment can turn color on (the runner's outer vitest hands FORCE_COLOR to its workers).
export function colorEnv(color: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["FORCE_COLOR"];
  delete env["NO_COLOR"];
  delete env["CI"];
  return color ? { ...env, FORCE_COLOR: "1" } : env;
}

export const HOOK_FAILS = {
  "e2e/slow-a.test.ts": [
    'import { beforeAll, describe, it } from "vitest";',
    'describe("lease (iOS)", () => {',
    '  beforeAll(() => { throw new Error("daemon did not start"); });',
    '  it("one", () => {});',
    "});",
    'describe("plain", () => { it("ok", () => {}); });',
    "",
  ].join("\n"),
};

export const COLLECT_FAILS = {
  "e2e/slow-b.test.ts": [
    'import { it } from "vitest";',
    'throw new Error("collect broke");',
    'it("never", () => {});',
    "",
  ].join("\n"),
};
