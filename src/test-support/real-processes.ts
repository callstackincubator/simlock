import childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

import { afterAll, afterEach, expect } from "vitest";

// why: a setup file of the unit and console DOM lanes (vitest.unit.config.ts, vitest.config.ts).
// A real process started by accident (a daemon built with its production adapters reads the host
// at every start) passes on an idle machine and times out on a busy one, so it is refused here on
// every machine (#2141). Test code that calls `node:child_process` itself means it. A process
// product code starts is let through only when the test file says so in its own text, or a helper
// says it for it.

const STARTERS = [
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
] as const;
const SAYS_SO = /node:child_process|\bNodeProcessRunner\b|\ballowRealProcesses\b/;
const TEST_CODE =
  /\.(?:test|spec)\.tsx?$|[\\/](?:test-[^\\/]*|testing)\.ts$|[\\/]test-support[\\/]|[\\/]src[\\/]test[\\/]/;
const FRAME = /\(?((?:file:\/\/)?[^\s()]+?\.(?:ts|tsx|mts|mjs|js)):\d+:\d+\)?$/;

interface Guard {
  readonly allowed: Set<string>;
  readonly said: Map<string, boolean>;
  readonly strays: string[];
}

// why: one state per worker, on the global object, so the guard is the same one whether a helper
// or the setup file loaded this module, and whether or not each test file gets its own modules.
const KEY = Symbol.for("simlock.test-support.real-processes");
const scope = globalThis as { [KEY]?: Guard };
const installed = scope[KEY] !== undefined;
const guard: Guard = (scope[KEY] ??= { allowed: new Set(), said: new Map(), strays: [] });

function testFile(): string {
  try {
    return expect.getState().testPath ?? "";
  } catch {
    return "";
  }
}

/**
 * why: for a helper that starts a process for the tests that call it, and for a test of product
 * code that starts one itself: the file running now may start real processes from here on.
 */
export function allowRealProcesses(): void {
  guard.allowed.add(testFile());
}

function saysSo(file: string): boolean {
  if (guard.allowed.has(file)) return true;
  let said = guard.said.get(file);
  if (said === undefined) {
    try {
      said = SAYS_SO.test(readFileSync(file, "utf8"));
    } catch {
      said = false;
    }
    guard.said.set(file, said);
  }
  return said;
}

// why: the agent-device proxy asks the kernel whether this Mac runs Apple silicon when it answers
// `/health`, from code of its own that no option of ours reaches. It catches a failed start and
// takes Node's own `process.arch`, so the guard fails the start for it here and starts nothing.
function isArm64Probe(command: string, args: unknown): boolean {
  return (
    basename(command) === "sysctl" &&
    Array.isArray(args) &&
    args.join(" ") === "-n hw.optional.arm64"
  );
}

function arm64ProbeAnswer(command: string): Error {
  return Object.assign(
    new Error(
      `\`${command} -n hw.optional.arm64\` is not started in tests; Node's arch stands for it.`,
    ),
    { code: "ENOENT" },
  );
}

// why: the file that called `node:child_process` is the first frame that is neither this file
// nor Node's own.
function calledFromTestCode(): boolean {
  for (const frame of (new Error().stack ?? "").split("\n").slice(1)) {
    const file = FRAME.exec(frame.trim())?.[1];
    if (file === undefined || file.startsWith("node:") || file.includes("real-processes."))
      continue;
    return TEST_CODE.test(file);
  }
  return false;
}

function refuse(command: string): Error {
  const file = testFile();
  const where = file === "" ? "while a test file loaded" : `in ${file}`;
  return new Error(
    `a real process, \`${command}\`, was started ${where}, which does not ask for one. ` +
      "A daemon a test starts takes `...hostFakes()` (src/test-support/host-fakes.ts), so it starts none. " +
      "A test of code that starts one names `NodeProcessRunner` or calls `allowRealProcesses()`.",
  );
}

if (!installed) {
  const target = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of STARTERS) {
    const real = target[name];
    if (real === undefined) continue;
    target[name] = function (this: unknown, ...args: unknown[]): unknown {
      const command = String(args[0]);
      if (isArm64Probe(command, args[1])) throw arm64ProbeAnswer(command);
      if (!calledFromTestCode() && !saysSo(testFile())) {
        const error = refuse(command);
        // why: the caller may catch the throw and go on with a fallback, so the test is also
        // failed by name once it ends.
        guard.strays.push(error.message);
        throw error;
      }
      return real.apply(this, args);
    };
  }
  syncBuiltinESMExports();
}

function failOnStrays(): void {
  const strays = guard.strays.splice(0);
  if (strays.length > 0) throw new Error([...new Set(strays)].join("\n"));
}

afterEach(failOnStrays);
afterAll(failOnStrays);
