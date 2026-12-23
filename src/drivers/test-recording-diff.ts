// fallow-ignore-file unused-file -- the setup file `recording-diff.config.ts` names; vitest loads it by path, no module imports it.
import { afterEach, expect, vi } from "vitest";

import {
  type BoundedRunOptions,
  type ProcessResult,
  type ProcessRunner,
  type ProcessRunOptions,
} from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";

import { toolName } from "./recording-process-runner.js";
import { answerDiff, isHelpCall, loadRecordings, optionDiff } from "./test-recordings.js";

/**
 * why: The setup file of the recording diff (`recording-diff.config.ts`): every answer a driver
 * test gives a tool call by hand is held to what the recorded tool printed for the same call. The
 * runners are watched from outside -- the shared scripted one, and whichever one a test builds a
 * driver with -- so no driver test changes and none can opt out.
 */
const recordings = loadRecordings();
const findings: string[] = [];
const pending: Promise<void>[] = [];
const scriptedHelp = new WeakMap<object, Map<string, string>>();

function helpOf(owner: object): Map<string, string> {
  const help = scriptedHelp.get(owner) ?? new Map<string, string>();
  scriptedHelp.set(owner, help);
  return help;
}

// why: judged at the launch: an emulator a test starts runs for the whole test and never answers.
function launched(owner: object, command: string, args: readonly string[]): void {
  findings.push(...optionDiff(recordings, { args, command }, helpOf(owner).get(toolName(command))));
}

function answered(
  owner: object,
  command: string,
  args: readonly string[],
  answer: Promise<ProcessResult>,
): void {
  pending.push(
    answer.then(
      (result) => {
        if (isHelpCall({ args, command }) && result.code === 0) {
          helpOf(owner).set(toolName(command), result.stdout);
        }
        findings.push(...answerDiff(recordings, { args, command }, result));
      },
      // why: a call that failed to run has no answer to hold to a recording.
      () => {},
    ),
  );
}

// why: two drivers a test builds on one runner must still share one: a driver may key what it shares by its runner.
const watchers = new WeakMap<ProcessRunner, ProcessRunner>();

function watched(inner: ProcessRunner): ProcessRunner {
  const known = watchers.get(inner);
  if (known !== undefined) return known;
  const watcher = watch(inner);
  watchers.set(inner, watcher);
  return watcher;
}

function watch(inner: ProcessRunner): ProcessRunner {
  return {
    run(command: string, args: readonly string[], options: BoundedRunOptions) {
      launched(inner, command, args);
      const answer = inner.run(command, args, options);
      answered(inner, command, args, answer);
      return answer;
    },
    spawn(command: string, args: readonly string[], options?: ProcessRunOptions) {
      launched(inner, command, args);
      return inner.spawn(command, args, options);
    },
    spawnStreaming: (command, args, options) => inner.spawnStreaming(command, args, options),
  };
}

// why: tests of a driver's parts hand the shared scripted runner to the part itself, past both services below.
const scriptedRun = ScriptedProcessRunner.prototype.run;
ScriptedProcessRunner.prototype.run = function watchedRun(
  this: ScriptedProcessRunner,
  command: string,
  args: readonly string[],
  options?: ProcessRunOptions,
): Promise<ProcessResult> {
  launched(this, command, args);
  const answer = scriptedRun.call(this, command, args, options);
  answered(this, command, args, answer);
  return answer;
};

// why: every driver is built from its services, so the runner is watched where they are made.
vi.mock("./android/index.js", async (original) => {
  const android = await original<typeof import("./android/index.js")>();
  return {
    ...android,
    createAndroidServices: (options: Parameters<typeof android.createAndroidServices>[0]) =>
      android.createAndroidServices({
        ...options,
        processRunner: watched(options.processRunner),
      }),
  };
});

vi.mock("./ios/index.js", async (original) => {
  const ios = await original<typeof import("./ios/index.js")>();
  return {
    ...ios,
    createIosServices: (options: Parameters<typeof ios.createIosServices>[0]) =>
      ios.createIosServices({ ...options, processRunner: watched(options.processRunner) }),
  };
});

afterEach(async () => {
  // why: a scripted child that hangs never settles; the diff reads the ones that ended.
  await Promise.race([
    Promise.all(pending.splice(0)),
    new Promise((resolve) => setImmediate(resolve)),
  ]);
  expect([...new Set(findings.splice(0))]).toEqual([]);
});
