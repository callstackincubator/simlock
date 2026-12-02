import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestCase } from "vitest/node";

import ProgressReporter from "./progress-reporter.js";

function testCase(state: "passed" | "failed", message?: string): TestCase {
  return {
    id: `case-${state}`,
    fullName: "lease > ends on release",
    module: {
      moduleId: join(process.cwd(), "e2e", "slow-x.test.ts"),
      relativeModuleId: "e2e/slow-x.test.ts",
    },
    result: () => ({
      state,
      errors: message === undefined ? undefined : [{ message }],
    }),
  } as unknown as TestCase;
}

function printed(run: () => void): string[] {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  run();
  return write.mock.calls.map(([chunk]) => String(chunk).replace(/^\S+ /, "").trimEnd());
}

describe("progress reporter", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints a START line when a test begins and an END line with its state when it ends", () => {
    const reporter = new ProgressReporter();
    const lines = printed(() => {
      reporter.onTestCaseReady(testCase("passed"));
      reporter.onTestCaseResult(testCase("passed"));
    });

    expect(lines).toEqual([
      "SLOW START e2e/slow-x.test.ts > lease > ends on release",
      "SLOW END passed 0s e2e/slow-x.test.ts > lease > ends on release",
    ]);
  });

  it("prints the first line of a failed test's first error after its END line", () => {
    const reporter = new ProgressReporter();
    const lines = printed(() => {
      reporter.onTestCaseReady(testCase("failed"));
      reporter.onTestCaseResult(testCase("failed", "waitFor timed out after 330000ms\nstack"));
    });

    expect(lines.slice(1)).toEqual([
      "SLOW END failed 0s e2e/slow-x.test.ts > lease > ends on release",
      "SLOW ERROR waitFor timed out after 330000ms",
    ]);
  });

  // why: vite resolves the project root through realpath and vitest names each test file under
  // it, while process.cwd() keeps the spelling the process started with: a Windows 8.3 short
  // name (C:\Users\RUNNER~1 for C:\Users\runneradmin, #2027) or, as here, a link.
  it("prints the test file relative to the project when the working directory reaches the project through a link", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "progress-root-")));
    const link = `${root}-link`;
    symlinkSync(root, link, "junction");
    vi.spyOn(process, "cwd").mockReturnValue(link);
    const linked = {
      id: "case-linked",
      fullName: "lease > ends on release",
      module: {
        moduleId: join(root, "e2e", "slow-x.test.ts"),
        relativeModuleId: "e2e/slow-x.test.ts",
        project: { config: { root } },
      },
      result: () => ({ state: "passed", errors: undefined }),
    } as unknown as TestCase;
    const reporter = new ProgressReporter();

    const lines = printed(() => {
      reporter.onTestCaseReady(linked);
      reporter.onTestCaseResult(linked);
    });

    expect(lines.map((l) => l.replaceAll("\\", "/"))).toEqual([
      "SLOW START e2e/slow-x.test.ts > lease > ends on release",
      "SLOW END passed 0s e2e/slow-x.test.ts > lease > ends on release",
    ]);
  });
});
