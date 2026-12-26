import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { NodeProcessTable } from "./index.js";
import { type ProcessResult } from "../process/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";

const PS_ARGS = ["-axo", "pid=,ppid=,time=,command="];

function table(platform: NodeJS.Platform, ...results: readonly ProcessResult[]) {
  const runner = new ScriptedProcessRunner(
    results.map((result) => ({
      match: {
        args: platform === "win32" ? [/./, /./, /./, /Win32_Process/] : PS_ARGS,
        command: platform === "win32" ? "powershell.exe" : "ps",
      },
      result,
    })),
  );
  return { runner, table: new NodeProcessTable({ platform, processRunner: runner }) };
}

const timedOut: ProcessResult = { code: null, endedBy: "timeout", stderr: "", stdout: "" };
const ok = (stdout: string): ProcessResult => ({ code: 0, stderr: "", stdout });

describe("NodeProcessTable", () => {
  it("reads every ps time format as seconds, keeps the command whole and skips a line it cannot read", async () => {
    const { table: processes } = table(
      "darwin",
      ok(
        [
          "    1     0   0:01.50 /sbin/launchd",
          "  200     1  1:02.50 /Applications/Xcode.app/Contents/MacOS/Xcode -arg with spaces",
          "  300   200 01:02:03 sim",
          "  400   300 2-01:02:03 long",
          "garbage line",
          "  500   1 notatime broken",
          "",
        ].join("\n"),
      ),
    );

    expect(await processes.list()).toEqual([
      { command: "/sbin/launchd", cpuSeconds: 1.5, pid: 1, ppid: 0 },
      {
        command: "/Applications/Xcode.app/Contents/MacOS/Xcode -arg with spaces",
        cpuSeconds: 62.5,
        pid: 200,
        ppid: 1,
      },
      { command: "sim", cpuSeconds: 3723, pid: 300, ppid: 200 },
      { command: "long", cpuSeconds: 176_523, pid: 400, ppid: 300 },
    ]);
  });

  it("reads a PowerShell answer captured on a real Windows host in 100-nanosecond units, with a process that has no command line", async () => {
    // why: captured with the query NodeProcessTable runs, on Windows 11 (10.0.22631) via `ssh DesktopWindows`; the first 20 lines of 104.
    const fixture = readFileSync(
      new URL("./fixtures/win32-process-table.txt", import.meta.url),
      "utf8",
    );
    const { table: processes, runner } = table("win32", ok(fixture));

    const entries = await processes.list();

    expect(entries).toHaveLength(20);
    expect(entries.slice(0, 3)).toEqual([
      { command: "", cpuSeconds: 1996.171875, pid: 0, ppid: 0 },
      { command: "", cpuSeconds: 4.6875, pid: 4, ppid: 0 },
      { command: "", cpuSeconds: 0, pid: 172, ppid: 4 },
    ]);
    expect(entries.find((entry) => entry.pid === 1508)).toEqual({
      command: "C:\\Windows\\system32\\svchost.exe -k DcomLaunch -p",
      cpuSeconds: 0.015625,
      pid: 1508,
      ppid: 1276,
    });
    expect(entries.find((entry) => entry.pid === 1536)?.command).toBe('"fontdrvhost.exe"');
    expect(runner.calls[0]?.options.timeoutMs).toBe(15_000);
  });

  it("tries ps twice for 30 s each, or once for 5 s when asked for a quick read, and throws when no try gave a table: only a timeout is tried again", async () => {
    const listed = ok("  1  0 0:01.00 /sbin/launchd");
    const failed: ProcessResult = { code: 1, stderr: "boom", stdout: "" };
    const aborted: ProcessResult = { ...timedOut, endedBy: "aborted" };
    const cases = [
      { limits: [30_000], name: "read at once", results: [listed] },
      { limits: [30_000, 30_000], name: "one timeout", results: [timedOut, listed] },
      {
        limits: [30_000, 30_000],
        name: "two timeouts",
        results: [timedOut, timedOut, listed],
        throws: "could not read the process table: timeout",
      },
      {
        limits: [30_000],
        name: "a non-zero exit",
        results: [failed, listed],
        throws: "could not read the process table: exit 1",
      },
      {
        limits: [30_000],
        name: "an ended read",
        results: [aborted, listed],
        throws: "could not read the process table: aborted",
      },
      { limits: [5_000], name: "quick, read at once", quick: true, results: [listed] },
      {
        limits: [5_000],
        name: "quick, a timeout",
        quick: true,
        results: [timedOut, listed],
        throws: "could not read the process table: timeout",
      },
    ];
    for (const { limits, name, quick, results, throws } of cases) {
      const { runner, table: processes } = table("darwin", ...results);
      const read = processes.list(quick === undefined ? undefined : { quick });
      if (throws === undefined) await expect(read, name).resolves.toHaveLength(1);
      else await expect(read, name).rejects.toThrow(throws);
      expect(
        runner.calls.map((call) => call.options.timeoutMs),
        name,
      ).toEqual(limits);
    }
  });
});
