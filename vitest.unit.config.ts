import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// why: a file that calls `vi.mock` or `vi.doMock` must load its module graph fresh: in a shared
// worker an earlier file may already have loaded the module it replaces (a Node builtin through
// the adapter under test), and the mock never reaches it. The files are found when the config
// loads, so a new one is isolated from its first commit, as `.dependency-cruiser.mjs` finds its
// components.
const MOCKS_A_MODULE = /\bvi\s*\.\s*(?:mock|doMock)\s*\(/;

const ROOT = fileURLToPath(new URL(".", import.meta.url));

const packages = existsSync(`${ROOT}packages`) ? readdirSync(`${ROOT}packages`) : [];
const testFiles = ["src", "ui", ...packages.map((name) => `packages/${name}/src`)]
  .filter((dir) => existsSync(`${ROOT}${dir}`))
  .flatMap((dir) =>
    readdirSync(`${ROOT}${dir}`, { recursive: true, encoding: "utf8" }).map(
      (path) => `${dir}/${path.replaceAll("\\", "/")}`,
    ),
  )
  .filter((file) => /\.test\.tsx?$/.test(file) && !file.includes("/node_modules/"));

interface SkipGroup {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  readonly keep: readonly string[];
}

// why: CI leaves a group of files out of a run whose result they cannot change (ADR 0127):
// `SIMLOCK_UNIT_SKIP` names groups of `src/test-support/unit-skip.json`, separated by commas.
// Unset, every file runs, on every host.
const skipNames = (process.env["SIMLOCK_UNIT_SKIP"] ?? "").split(",").filter((name) => name !== "");
const skipGroups = (
  skipNames.length === 0
    ? {}
    : JSON.parse(readFileSync(`${ROOT}src/test-support/unit-skip.json`, "utf8"))
) as Readonly<Record<string, SkipGroup>>;
const skippedFiles = skipNames.flatMap((name) => {
  const group = skipGroups[name];
  if (group === undefined) {
    throw new Error(
      `SIMLOCK_UNIT_SKIP names "${name}", no group of src/test-support/unit-skip.json`,
    );
  }
  return testFiles.filter(
    (file) =>
      (group.files.includes(file) || group.folders.some((folder) => file.startsWith(folder))) &&
      !group.keep.includes(file),
  );
});

const isolatedFiles = testFiles
  .filter((file) => MOCKS_A_MODULE.test(readFileSync(`${ROOT}${file}`, "utf8")))
  .filter((file) => !skippedFiles.includes(file));

// why: `--project unit` matches this config's name, so it runs both groups, and a named file
// runs in whichever group holds it. Each group's name is `unit (<group>)`.
export default defineConfig({
  test: {
    name: "unit",
    // why: `ui/` holds the console's own unit tests: plain functions and static markup, no DOM.
    // Pages in a DOM are the `ui-dom` project's; the browser lane is Playwright's.
    // The timing files measure throughput and latency of GiB transfers: they run one at a time
    // (`pnpm test:timing`) so another file's load cannot move a number.
    exclude: [
      "**/node_modules/**",
      "src/**/*.timing.test.ts",
      "packages/*/src/**/*.timing.test.ts",
      "ui/**/*.dom.test.tsx",
    ],
    // why: the script tests under src/ spawn node, git and a fake gh per case; under a full
    // parallel run the default five seconds times three of them out (lint-rules, claim,
    // mutate) while each passes alone in under a second. A hang still fails within 20 s.
    testTimeout: 20_000,
    // why: a cleanup hook stops daemons and removes their folders, and `removeDirectory`
    // retries a busy folder for up to 10 s; the default 10 s would cut it short.
    hookTimeout: 20_000,
    // why: the default looks again every 50 ms, idle time in each of hundreds of polls.
    expect: { poll: { interval: 5 } },
    setupFiles: [
      "src/test-support/git-bash-env.ts",
      "src/test-support/model-policy-env.ts",
      "src/test-support/real-processes.ts",
      "src/test-support/quick-waits.ts",
    ],
    projects: [
      {
        test: {
          name: "isolated",
          include: isolatedFiles,
        },
      },
      {
        test: {
          name: "shared",
          include: ["src/**/*.test.ts", "packages/*/src/**/*.test.ts", "ui/**/*.test.{ts,tsx}"],
          exclude: [...isolatedFiles, ...skippedFiles],
          // why: a fresh worker per file, loading the same modules again, made a pass of 558
          // files take 53 s where shared workers took 32 s (#2157).
          isolate: false,
          setupFiles: ["src/test-support/shared-worker.ts"],
        },
      },
    ],
  },
});
