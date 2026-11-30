import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { killProcessTree } from "./process-tree-kill.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

/** why: a first PowerShell start on a loaded Windows host; the kills seen on CI took up to 10 s and more (#1965). */
const SLOW_POWERSHELL_MS = 15_000;

/**
 * why: stands in for `powershell.exe` running the kill script. It ends what the script ends after
 * `SLOW_POWERSHELL_MS`, unless it is killed first, by its caller or by `spawn`'s own `timeout`.
 */
function slowPowerShell(endTree: () => void): (options: SpawnOptions) => ChildProcess {
  return (options) => {
    const killer = new EventEmitter();
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(done);
      clearTimeout(limit);
      killer.emit("exit", code, signal);
    };
    const done = setTimeout(() => {
      endTree();
      finish(0, null);
    }, SLOW_POWERSHELL_MS);
    const limit =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => finish(null, "SIGTERM"), options.timeout);
    const kill = (): boolean => {
      finish(null, "SIGTERM");
      return true;
    };
    return Object.assign(killer, { kill }) as unknown as ChildProcess;
  };
}

/**
 * why: `killChildren` ends an emulator's qemu on Windows, and only PowerShell can tell qemu from
 * the shared `netsimd`. A kill that gives up on a slow PowerShell ends the process Node holds
 * alone and leaves qemu running with the guest's RAM. PowerShell's speed cannot be set in a test,
 * so the helper is a fake on a fake clock.
 */
describe("killProcessTree on Windows", () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, "platform", { value: "win32" });
  });

  afterEach(() => {
    if (original !== undefined) Object.defineProperty(process, "platform", original);
    vi.mocked(spawn).mockReset();
    vi.useRealTimers();
  });

  it.each([
    ["children", ["program", "qemu"]],
    ["grandchildren", ["conhost", "program", "qemu"]],
  ] as const)(
    "a %s kill whose PowerShell takes 15 s waits for it, rather than ending the process Node holds alone",
    async (windowsKill, tree) => {
      const ended: string[] = [];
      const child = {
        exitCode: null,
        signalCode: null,
        kill: () => ended.push(`${tree[0]} alone`),
      } as unknown as ChildProcess;
      const powerShell = slowPowerShell(() => ended.push(...tree));
      vi.mocked(spawn).mockImplementation(((
        _command: string,
        _args: readonly string[],
        options: SpawnOptions,
      ) => powerShell(options)) as unknown as typeof spawn);

      killProcessTree(child, 42, "SIGKILL", windowsKill);

      await vi.advanceTimersByTimeAsync(SLOW_POWERSHELL_MS - 1);
      expect(ended).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      expect(ended).toEqual(tree);
    },
  );
});
