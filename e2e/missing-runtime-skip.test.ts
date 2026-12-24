import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { REPO_ROOT } from "./helpers/index.js";

const execFileAsync = promisify(execFile);

const CASE = "on iOS 18.5";

// why: the slow file gives a case's result only to a reporter; a skip's reason is its note.
const REPORTER = `
import { writeFileSync } from "node:fs";
export default class {
  results = [];
  onTestCaseResult(testCase) {
    const result = testCase.result();
    this.results.push({
      name: testCase.name,
      state: result.state,
      note: result.note ?? null,
      errors: (result.errors ?? []).map((error) => error.message),
    });
  }
  onTestRunEnd() {
    writeFileSync(process.env.REPRO_RESULTS, JSON.stringify(this.results));
  }
}
`;

// why: a real-driver env keeps SIMLOCK_DRIVERS_MODULE from the process, so the slow file's daemon
// talks to the fake driver, whose catalog lists iOS 26.2 and no 18.5, as the MacBook Pro worker's
// did (#2068). The case throws before any lease, so no simulator is booted. The slow file skips
// itself off darwin, which would read as the same skip, hence darwin-only.
describe.skipIf(process.platform !== "darwin")("a slow-lane case whose runtime is missing", () => {
  it("the slim file's iOS 18.5 case, on a worker whose catalog pairs no model with iOS 18.5, is skipped with that reason instead of failing", async () => {
    const work = await mkdtemp(join(tmpdir(), "sl-rt-"));
    try {
      const script = join(work, "fake-driver-script.json");
      const reporter = join(work, "reporter.mjs");
      const results = join(work, "results.json");
      await writeFile(
        script,
        JSON.stringify({ ios: { knownModels: ["iPhone 17"], availableOsVersions: ["26.2"] } }),
        "utf8",
      );
      await writeFile(reporter, REPORTER, "utf8");

      await execFileAsync(
        process.execPath,
        [
          join(REPO_ROOT, "node_modules/vitest/vitest.mjs"),
          "run",
          "--project",
          "e2e",
          "e2e/slow-ios-slim.test.ts",
          "-t",
          CASE,
          `--reporter=${reporter}`,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            REPRO_RESULTS: results,
            SIMLOCK_DRIVERS_MODULE: join(REPO_ROOT, "dist/e2e/index.js"),
            SIMLOCK_FAKE_DRIVER_SCRIPT: script,
            SIMLOCK_FAKE_DRIVER_LOG: join(work, "fake-driver-calls.jsonl"),
            SIMLOCK_FAKE_DRIVER_PLATFORMS: "ios",
            SIMLOCK_E2E_LANE_HOME: join(work, "h"),
          },
          timeout: 300_000,
        },
      ).catch(() => undefined);

      const ran = (
        JSON.parse(await readFile(results, "utf8")) as {
          name: string;
          state: string;
          note: string | null;
          errors: string[];
        }[]
      ).filter((result) => result.name.includes(CASE));
      expect(ran).toEqual([
        {
          name: "a lease of --mode slim --except store on iOS 18.5 boots once with every store service on and the rest of slim off",
          state: "skipped",
          note: "simlock catalog pairs no iOS model with iOS 18.5",
          errors: [],
        },
      ]);
    } finally {
      await rm(work, { force: true, recursive: true });
    }
  });
});
