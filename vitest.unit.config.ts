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

function findTestFiles(dir: string): string[] {
  if (!existsSync(`${ROOT}${dir}`)) return [];
  return readdirSync(`${ROOT}${dir}`, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist" ? [] : findTestFiles(path);
    }
    return /\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const packages = existsSync(`${ROOT}packages`)
  ? readdirSync(`${ROOT}packages`, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  : [];
const isolatedFiles = ["src", "ui", ...packages.map((entry) => `packages/${entry.name}/src`)]
  .flatMap(findTestFiles)
  .filter((file) => MOCKS_A_MODULE.test(readFileSync(`${ROOT}${file}`, "utf8")));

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
    setupFiles: ["src/test-support/git-bash-env.ts"],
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
          exclude: isolatedFiles,
          // why: a fresh worker per file, loading the same modules again, made a pass of 558
          // files take 53 s where shared workers took 32 s (#2157).
          isolate: false,
          setupFiles: ["src/test-support/shared-worker.ts"],
        },
      },
    ],
  },
});
