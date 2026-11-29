import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { createVitest } from "vitest/node";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVENTS_TEST = join(REPO_ROOT, "ui/src/model/events.test.ts");

interface StrykerConfig {
  readonly vitest: { readonly configFile: string; readonly pool?: "threads" | "forks" };
}

/**
 * why: `@stryker-mutator/vitest-runner` creates Vitest in-process with stryker.config.mjs's config
 * file and pool (`threads` unless it names one), then before each run writes
 * `project.config.testNamePattern` on every project: a regex of the covering tests for a mutant,
 * `undefined` for the dry run. This does the same.
 */
async function runAsStryker(pattern: RegExp | undefined): Promise<Map<string, string>> {
  const stryker = (
    (await import(join(REPO_ROOT, "stryker.config.mjs"))) as { default: StrykerConfig }
  ).default;
  const vitest = await createVitest("test", {
    root: REPO_ROOT,
    config: join(REPO_ROOT, stryker.vitest.configFile),
    pool: stryker.vitest.pool ?? "threads",
    maxWorkers: 1,
    watch: false,
    reporters: [],
  });
  try {
    // why: the runner writes `undefined` for the dry run, which the declared type does not allow.
    for (const project of vitest.projects) {
      (project.config as { testNamePattern?: RegExp | undefined }).testNamePattern = pattern;
    }
    await vitest.start([EVENTS_TEST]);
    const states = new Map<string, string>();
    for (const module of vitest.state.getTestModules()) {
      for (const test of module.children.allTests()) states.set(test.name, test.result().state);
    }
    return states;
  } finally {
    await vitest.close();
  }
}

describe("a Stryker run under vitest.mutate.config.ts", () => {
  it("runs only the two tests a mutant's filter names, and its dry run fails none of the file's tests", async () => {
    const mutantRun = await runAsStryker(
      /(?:is the workerId its payload names|is refused as unreadable when the answer has no events list)\s*$/,
    );
    const ran = [...mutantRun].filter(([, state]) => state !== "skipped").map(([name]) => name);
    expect(ran.sort()).toEqual([
      "is refused as unreadable when the answer has no events list",
      "is the workerId its payload names",
    ]);
    expect(mutantRun.get("is the workerId its payload names")).toBe("passed");
    expect(mutantRun.get("is refused as unreadable when the answer has no events list")).toBe(
      "passed",
    );

    const dryRun = await runAsStryker(undefined);
    expect(dryRun.size).toBeGreaterThan(2);
    expect([...dryRun.values()].filter((state) => state === "failed")).toEqual([]);
  }, 60_000);
});
