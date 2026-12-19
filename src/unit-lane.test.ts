import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

import { removeDirectory } from "./test-support/remove-directory.js";
import { blankSource } from "./test-support/source-text.js";
import { VITEST } from "./test-support/vitest-run.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// why: each file notes its process and how many files that process had run, then leaves behind
// every kind of state a test can set. The two plain files are alike, so the claim holds in
// either order.
const LEAVES_STATE = `import { appendFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const shared = globalThis as { leftBehind?: number; filesRun?: number };
const found = {
  fakeTimers: vi.isFakeTimers(),
  global: shared.leftBehind,
  stubbed: process.env["LEFT_STUBBED"],
  written: process.env["LEFT_WRITTEN"],
};
shared.filesRun = (shared.filesRun ?? 0) + 1;

it("starts with none of the state a file before it left", () => {
  appendFileSync(process.env["MARKS"] ?? "", \`\${import.meta.url.split("/").pop()} \${process.pid} \${shared.filesRun}\\n\`);
  expect(found).toEqual({ fakeTimers: false, global: undefined, stubbed: undefined, written: undefined });
});

it("leaves fake timers, a stubbed global, a stubbed variable and a written one", () => {
  vi.useFakeTimers();
  vi.stubGlobal("leftBehind", 1);
  vi.stubEnv("LEFT_STUBBED", "1");
  process.env["LEFT_WRITTEN"] = "1";
});
`;

// why: the call is spelled in parts so this file, which only writes it, does not mock a module.
const MOCKS_A_MODULE = `${LEAVES_STATE}
${["vi", "mock"].join(".")}("node:os", () => ({ hostname: () => "mocked" }));
`;

const work = mkdtempSync(join(tmpdir(), "unit-lane-"));

afterAll(() => removeDirectory(work));

function runUnitLane(files: Record<string, string>): {
  readonly output: string;
  readonly marks: ReadonlyMap<string, { readonly pid: string; readonly filesRun: number }>;
} {
  writeFileSync(join(work, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(work, "vitest.config.ts"),
    'export default { test: { projects: ["vitest.unit.config.ts"] } };',
  );
  // why: the config imports `vitest/config`, which resolves from the folder the config is in.
  symlinkSync(join(REPO_ROOT, "node_modules"), join(work, "node_modules"), "junction");
  for (const file of [
    "vitest.unit.config.ts",
    "src/test-support/git-bash-env.ts",
    "src/test-support/model-policy-env.ts",
    "src/test-support/model-routing.fixture.json",
    "src/test-support/real-processes.ts",
    "src/test-support/shared-worker.ts",
  ]) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    copyFileSync(join(REPO_ROOT, file), join(work, file));
  }
  for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
  const marks = join(work, "marks.txt");
  writeFileSync(marks, "");
  // why: CI names the groups its own run leaves out (ADR 0127); this copy of the lane holds none.
  const { SIMLOCK_UNIT_SKIP: _skip, ...env } = process.env;
  const ran = spawnSync(process.execPath, [VITEST, "run", "--project", "unit", "--maxWorkers=1"], {
    cwd: work,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...env, MARKS: marks },
  });
  const lines = readFileSync(marks, "utf8").trim().split("\n");
  return {
    // why: CI forces colour, which puts escape codes inside vitest's summary line.
    output: stripVTControlCharacters(`${ran.stdout}${ran.stderr}`),
    marks: new Map(
      lines.map((line) => {
        const [file = "", pid = "", filesRun = ""] = line.split(" ");
        return [file, { pid, filesRun: Number(filesRun) }];
      }),
    ),
  };
}

describe("the unit lane (vitest.unit.config.ts)", () => {
  // why: the test waits for a second vitest, started in a child process, to load its config and
  // run three files; on a loaded machine its start alone can pass the lane's 20 s.
  it("runs the files that mock no module in one shared worker, none seeing the state the file before it left, and a file that calls vi.mock in a worker of its own", () => {
    const { output, marks } = runUnitLane({
      "src/first.test.ts": LEAVES_STATE,
      "src/second.test.ts": LEAVES_STATE,
      "src/mocking.test.ts": MOCKS_A_MODULE,
    });

    expect(output).toContain("Tests  6 passed (6)");
    const first = marks.get("first.test.ts");
    const second = marks.get("second.test.ts");
    const mocking = marks.get("mocking.test.ts");
    expect(first?.pid).toBe(second?.pid);
    expect([first?.filesRun, second?.filesRun].sort()).toEqual([1, 2]);
    expect(mocking?.pid).not.toBe(first?.pid);
    expect(mocking?.filesRun).toBe(1);
  }, 60_000);
});

// why: the configs that name setup files; vitest runs a setup file again for every test file.
const CONFIGS = [
  "vitest.config.ts",
  "vitest.unit.config.ts",
  "src/drivers/recording-diff.config.ts",
];

function setupFiles(): ReadonlySet<string> {
  const named = new Set<string>();
  for (const config of CONFIGS) {
    const text = readFileSync(join(REPO_ROOT, config), "utf8");
    for (const [, path = ""] of text.matchAll(/"([^"]+\.tsx?)"/g)) {
      for (const candidate of [join(REPO_ROOT, path), join(REPO_ROOT, dirname(config), path)]) {
        if (existsSync(candidate)) named.add(candidate);
      }
    }
  }
  return named;
}

function helperFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist" ? [] : helperFiles(path);
    }
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("test helpers in a worker shared between files", () => {
  it("register no hook when they load, since a loaded helper is not loaded again and its hook would reach only the first file; a setup file, which runs for every file, may", () => {
    const packages = readdirSync(join(REPO_ROOT, "packages")).map((name) =>
      join(REPO_ROOT, "packages", name, "src"),
    );
    const helpers = [join(REPO_ROOT, "src"), join(REPO_ROOT, "ui"), ...packages].flatMap(
      helperFiles,
    );
    const setups = setupFiles();
    const registersOnLoad = (path: string) =>
      /^(?:beforeEach|afterEach|beforeAll|afterAll)\(/m.test(
        blankSource(readFileSync(path, "utf8"), { strings: true }),
      );

    expect([...setups].filter(registersOnLoad).length).toBeGreaterThan(0);
    expect(
      helpers
        .filter((path) => !setups.has(path) && registersOnLoad(path))
        .map((path) => path.slice(REPO_ROOT.length + 1)),
    ).toEqual([]);
  });
});
