import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NodeProcessRunner, type ProcessResult, type ProcessRunner } from "../process/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";
import { NodeProcessSupervisor } from "./index.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

function nodeSupervisor(): NodeProcessSupervisor {
  return new NodeProcessSupervisor({
    platform: process.platform,
    processRunner: new NodeProcessRunner(),
  });
}

/**
 * why: Runs a process to completion and hands back the pid it no longer occupies. `wait()` can
 * settle on the stdio close that precedes the OS reaping the child, so callers still have
 * to wait for the pid itself to go.
 */
async function retiredPid(): Promise<number> {
  const handle = new NodeProcessRunner().spawn(process.execPath, ["-e", ""]);
  await handle.wait();
  return handle.pid;
}

async function goneFrom(supervisor: NodeProcessSupervisor, pid: number): Promise<void> {
  await vi.waitFor(() => {
    expect(supervisor.isAlive(pid)).toBe(false);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NodeProcessSupervisor", () => {
  it("reports a running process as alive", () => {
    expect(nodeSupervisor().isAlive(process.pid)).toBe(true);
  });

  it("reports a process that has exited as gone", async () => {
    const supervisor = nodeSupervisor();

    await goneFrom(supervisor, await retiredPid());
  });

  it.each([0, -1, -4242, 7.5, Number.NaN, 2 ** 31])(
    "reports a pid that addresses no single process as not alive (%s)",
    (pid) => {
      // why: `process.kill(0, ...)` signals this daemon's whole process group and `-1` every
      // process the user owns, so a pid read back from a corrupt record on disk must never
      // reach it. Answering "alive" is what would send the caller looking for it with a
      // SIGKILL.
      expect(nodeSupervisor().isAlive(pid)).toBe(false);
    },
  );

  it.each([0, -1, 7.5])("refuses to signal anything for the pid %s", (pid) => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

    nodeSupervisor().signal(pid, "SIGKILL");

    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ["win32", true, true],
    ["win32", false, false],
    ["linux", true, false],
  ] as const)(
    "on %s, a signal with tree %s ends the process and what it started through PowerShell: %s",
    async (platform, tree, throughPowerShell) => {
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      // why: the third entry is a read of the wrapper that a fallback would answer with the
      // same line, so a fallback after the script's exit 0 would signal and fail this case.
      const runner = new ScriptedProcessRunner(
        throughPowerShell
          ? [1, 2, 3].map(() => ({
              match: { args: [/.*/, /.*/, /.*/, /.*/], command: "powershell.exe" },
              result: { code: 0, stderr: "", stdout: "conhost.exe --headless adb\r\n" },
            }))
          : [],
      );

      new NodeProcessSupervisor({ platform, processRunner: runner }).signal(4242, "SIGTERM", {
        tree,
      });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(runner.calls.map((call) => call.command)).toEqual(
        throughPowerShell ? ["powershell.exe", "powershell.exe"] : [],
      );
      expect(kill).toHaveBeenCalledTimes(throughPowerShell ? 0 : 1);
      const encoded = runner.calls[1]?.args.at(-1);
      if (encoded !== undefined) {
        const script = Buffer.from(encoded, "base64").toString("utf16le");
        expect(script, "only processes that started after their parent are listed").toContain(
          "Where-Object { $_.CreationDate -ge $parent.CreationDate }",
        );
        expect(script, "grandchildren are ended too").toContain("$grandchildren");
        expect(script).toContain("ProcessId = 4242");
      }
    },
  );

  const wrapperLine = "conhost.exe --headless adb";
  const timedOut = { code: null, stderr: "", stdout: "", endedBy: "timeout" as const };
  it.each([
    {
      name: "never finishes and the pid still shows the wrapper",
      first: wrapperLine,
      result: timedOut,
      later: wrapperLine,
      signalled: true,
    },
    {
      name: "never finishes and the pid now shows another process",
      first: wrapperLine,
      result: timedOut,
      later: "notepad.exe",
      signalled: false,
    },
    {
      name: "never finishes and the pid shows nothing",
      first: wrapperLine,
      result: timedOut,
      later: "",
      signalled: false,
    },
    {
      name: "never finishes and the pid showed nothing before either",
      first: "",
      result: timedOut,
      later: "",
      signalled: false,
      calls: 2,
    },
    {
      // why: the later read is scripted with the wrapper's line, so a fallback after this exit
      // would read it and signal; the case proves none runs by the unread script.
      name: "exits because the wrapper is already gone",
      first: wrapperLine,
      result: { code: 1, stderr: "gone", stdout: "" },
      later: wrapperLine,
      signalled: false,
      calls: 2,
    },
  ])(
    "when the PowerShell call that ends its tree $name, the wrapper is signalled: $signalled",
    async ({ first, result, later, signalled, ...rest }) => {
      const calls = "calls" in rest ? rest.calls : 3;
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      const anyPowerShell = { args: [/.*/, /.*/, /.*/, /.*/], command: "powershell.exe" };
      const read = (stdout: string) => ({
        match: anyPowerShell,
        result: { code: 0, stderr: "", stdout },
      });
      const runner = new ScriptedProcessRunner([
        read(`${first}\r\n`),
        { match: anyPowerShell, result },
        read(`${later}\r\n`),
      ]);

      new NodeProcessSupervisor({ platform: "win32", processRunner: runner }).signal(
        4242,
        "SIGTERM",
        { tree: true },
      );

      await vi.waitFor(() => expect(runner.calls).toHaveLength(calls));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(runner.calls).toHaveLength(calls);
      expect(kill).toHaveBeenCalledTimes(signalled ? 1 : 0);
    },
  );

  it("treats signalling a process that is already gone as a no-op", async () => {
    const supervisor = nodeSupervisor();
    const pid = await retiredPid();
    await goneFrom(supervisor, pid);

    expect(() => supervisor.signal(pid, "SIGTERM")).not.toThrow();
  });
});

/**
 * why: `ScriptedProcessRunner` can answer `endedBy: "timeout"` for a call the real runner never
 * times, so this is the supervisor over the real runner. Only the child is a fake: a PowerShell
 * that never exits by itself, on a fake clock.
 */
describe("NodeProcessSupervisor, a Windows tree kill through the real process runner", () => {
  const wrapper = 4242;
  const powerShell = 777;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { signal: "SIGTERM", now: "conhost.exe --headless adb", signalled: true },
    { signal: "SIGKILL", now: "conhost.exe --headless adb", signalled: true },
    { signal: "SIGTERM", now: "notepad.exe", signalled: false },
  ] as const)(
    "a $signal whose PowerShell hangs ends that PowerShell at 10 s and then signals the wrapper alone: $signalled when the pid now shows $now",
    async ({ signal, now, signalled }) => {
      const sent: string[] = [];
      const child = Object.assign(new EventEmitter(), {
        exitCode: null,
        kill: (): true => end(),
        pid: powerShell,
        signalCode: null as NodeJS.Signals | null,
        stderr: null,
        stdin: null,
        stdout: null,
      });
      const end = (): true => {
        sent.push("PowerShell ended");
        child.signalCode = "SIGTERM";
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
        return true;
      };
      vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
      // why: the runner ends a child by its process group off Windows and by its handle on it.
      vi.spyOn(process, "kill").mockImplementation((pid, sentSignal) => {
        if (pid === -powerShell) return end();
        sent.push(`${String(sentSignal)} to ${String(pid)}`);
        return true;
      });

      // why: only the tree-kill run is the real runner's; the two command-line reads answer from a script, the wrapper's before the kill and the pid's after it.
      const real = new NodeProcessRunner();
      const reads = ["conhost.exe --headless adb", now];
      const readBounds: number[] = [];
      const processRunner: ProcessRunner = {
        run: (command, args, options) =>
          args.includes("-Command")
            ? (readBounds.push(options.timeoutMs),
              Promise.resolve({ code: 0, stderr: "", stdout: `${reads.shift() ?? ""}\r\n` }))
            : real.run(command, args, options),
        spawn: (command, args, options) => real.spawn(command, args, options),
        spawnStreaming: (command, args, options) => real.spawnStreaming(command, args, options),
      };

      new NodeProcessSupervisor({ platform: "win32", processRunner }).signal(wrapper, signal, {
        tree: true,
      });

      expect(vi.mocked(spawn).mock.lastCall?.[0]).toBe("powershell.exe");
      // why: the wrapper's read, started with the kill, may not answer after 5 s, the bound it had before the Windows read became 15 s, so a pid reused later is not matched by it.
      expect(readBounds).toEqual([5_000]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual(
        signalled ? ["PowerShell ended", `${signal} to ${String(wrapper)}`] : ["PowerShell ended"],
      );
      expect(readBounds, "the pid's later read keeps the 15 s PowerShell bound").toEqual([
        5_000, 15_000,
      ]);
      // why: past the runner's own SIGKILL grace, nothing is sent twice.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toHaveLength(signalled ? 2 : 1);
    },
  );
});

const posixRead = ["-ww", "-o", "args=", "-p", "4242"];
const windowsRead = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=4242').CommandLine",
];

function answering(
  command: string,
  args: readonly string[],
  result: Partial<ProcessResult>,
): ScriptedProcessRunner {
  return new ScriptedProcessRunner([
    { match: { args, command }, result: { code: 0, stderr: "", stdout: "", ...result } },
  ]);
}

describe("NodeProcessSupervisor.commandLine", () => {
  it.each([
    {
      args: posixRead,
      boundMs: 5000,
      command: "ps",
      line: "/opt/node/bin/node /opt/ad/daemon.js --simlock-home=/home/a b/.simlock",
      platform: "linux",
      stdout: "/opt/node/bin/node /opt/ad/daemon.js --simlock-home=/home/a b/.simlock\n",
    },
    {
      args: posixRead,
      boundMs: 5000,
      command: "ps",
      line: "/sdk/platform-tools/adb -P 5038 nodaemon server",
      platform: "darwin",
      stdout: "/sdk/platform-tools/adb -P 5038 nodaemon server\n",
    },
    {
      args: windowsRead,
      boundMs: 15000,
      command: "powershell.exe",
      line: String.raw`C:\Program Files\nodejs\node.exe C:\ad\daemon.js --simlock-home=C:\Users\John Smith\.simlock`,
      platform: "win32",
      stdout:
        String.raw`"C:\Program Files\nodejs\node.exe" C:\ad\daemon.js "--simlock-home=C:\Users\John Smith\.simlock"` +
        "\r\n",
    },
    {
      args: windowsRead,
      boundMs: 15000,
      command: "powershell.exe",
      line: String.raw`C:\Sdk/platform-tools/adb.exe -P 5038 nodaemon server`,
      platform: "win32",
      stdout: String.raw`C:\Sdk/platform-tools/adb.exe -P 5038 nodaemon server` + "\r\n",
    },
    {
      args: windowsRead,
      boundMs: 15000,
      command: "powershell.exe",
      line: String.raw`C:\x.exe a"b c\ d\e  f`,
      platform: "win32",
      stdout: String.raw`C:\x.exe "a\"b" "c\\" d\e "" f` + "\r\n",
    },
  ] as const)(
    "reads a $platform pid's arguments through $command, bounded at $boundMs ms, and answers them unquoted, joined by single spaces: $line",
    async ({ args, boundMs, command, line, platform, stdout }) => {
      const runner = answering(command, args, { stdout });
      const supervisor = new NodeProcessSupervisor({ platform, processRunner: runner });

      await expect(supervisor.commandLine(4242)).resolves.toBe(line);
      expect(runner.calls.map((call) => call.options.timeoutMs)).toEqual([boundMs]);
    },
  );

  it.each([
    ["linux", "exits non-zero", "ps", posixRead, { code: 1, stdout: "/usr/bin/node a.js\n" }],
    ["linux", "prints nothing", "ps", posixRead, { stdout: "\n" }],
    [
      "win32",
      "exits non-zero",
      "powershell.exe",
      windowsRead,
      { code: 1, stdout: "node a.js\r\n" },
    ],
    ["win32", "prints nothing", "powershell.exe", windowsRead, { stdout: "\r\n" }],
    [
      "win32",
      "is ended at its time limit",
      "powershell.exe",
      windowsRead,
      { code: null, stdout: "node a.js\r\n" },
    ],
  ] as const)(
    "answers undefined on %s when the read %s",
    async (platform, _case, command, args, result) => {
      const runner = answering(command, args, result);

      await expect(
        new NodeProcessSupervisor({ platform, processRunner: runner }).commandLine(4242),
      ).resolves.toBeUndefined();
      expect(runner.calls).toHaveLength(1);
    },
  );

  it.each(["linux", "win32"] as const)(
    "answers undefined on %s when the read cannot be started at all",
    async (platform) => {
      const runner = new ScriptedProcessRunner([]);

      await expect(
        new NodeProcessSupervisor({ platform, processRunner: runner }).commandLine(4242),
      ).resolves.toBeUndefined();
      expect(runner.calls).toHaveLength(1);
    },
  );

  it.each([0, -1, 7.5, 2 ** 31])(
    "answers undefined and runs nothing for the pid %s, which addresses no single process",
    async (pid) => {
      const runner = new ScriptedProcessRunner([]);

      await expect(
        new NodeProcessSupervisor({ platform: "win32", processRunner: runner }).commandLine(pid),
      ).resolves.toBeUndefined();
      expect(runner.calls).toEqual([]);
    },
  );
});

/**
 * why: the bound is the real runner's timer, which `ScriptedProcessRunner` never runs, so this is
 * the supervisor over the real runner; only the child is a fake, a PowerShell that answers when
 * the test says, on a fake clock. The Windows unit job's real reads took 3.1 s to 4.1 s when they
 * passed and were ended at 5 s when they did not (#2342).
 */
describe("NodeProcessSupervisor.commandLine on win32, through the real process runner", () => {
  const line = String.raw`"C:\Program Files\nodejs\node.exe" C:\ad\daemon.js` + "\r\n";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function fakePowerShell(): { readonly answer: () => void; readonly ended: () => boolean } {
    let killed = false;
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      kill: (): true => end(),
      pid: 778,
      signalCode: null as NodeJS.Signals | null,
      stderr: new PassThrough(),
      stdin: null,
      stdout: new PassThrough(),
    });
    const exit = (code: number | null, signal: NodeJS.Signals | null): void => {
      child.stdout.end();
      child.stderr.end();
      child.exitCode = code;
      child.signalCode = signal;
      child.emit("exit", code, signal);
      child.emit("close", code, signal);
    };
    const end = (): true => {
      killed = true;
      exit(null, "SIGTERM");
      return true;
    };
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
    // why: the runner ends a child by its process group off Windows and by its handle on it.
    vi.spyOn(process, "kill").mockImplementation((pid) => (pid === -778 ? end() : true));
    return {
      answer: () => {
        child.stdout.write(line);
        exit(0, null);
      },
      ended: () => killed,
    };
  }

  it("waits 15 s for PowerShell: an answer at 14,999 ms gives the line, and a PowerShell still silent at 15 s is ended then and gives undefined", async () => {
    const supervisor = new NodeProcessSupervisor({
      platform: "win32",
      processRunner: new NodeProcessRunner(),
    });

    const late = fakePowerShell();
    const answered = supervisor.commandLine(4242);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(late.ended(), "a PowerShell slower than 5 s is not ended before it answers").toBe(false);
    late.answer();
    await expect(answered).resolves.toBe(
      String.raw`C:\Program Files\nodejs\node.exe C:\ad\daemon.js`,
    );

    const silent = fakePowerShell();
    let settled = false;
    const unanswered = supervisor.commandLine(4242).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect({ ended: silent.ended(), settled }).toEqual({ ended: false, settled: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.ended()).toBe(true);
    await expect(unanswered).resolves.toBeUndefined();
  });
});

describe.runIf(process.platform === "win32")("NodeProcessSupervisor on a Windows host", () => {
  it("reads a running child's real command line, a quoted path and a non-ASCII argument included", async () => {
    const runner = new NodeProcessRunner();
    const child = runner.spawn(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
      "marker with spaces",
      "Zoë",
    ]);
    try {
      const line = await new NodeProcessSupervisor({
        platform: "win32",
        processRunner: runner,
      }).commandLine(child.pid);

      expect(line).toBe(
        `${process.execPath} -e setInterval(() => {}, 1000) marker with spaces Zoë`,
      );
    } finally {
      child.kill("SIGKILL");
      await child.wait();
    }
  }, 30_000);
});
