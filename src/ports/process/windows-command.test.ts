import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HeadlessStdinError } from "./headless-stdin.js";
import { NodeProcessRunner, type ProcessHandle, type ProcessRunOptions } from "./index.js";
import { windowsKillScript } from "./process-tree-kill.js";
import { childLaunch, headlessLaunch } from "./windows-command.js";

const sdkmanager = String.raw`C:\Android\Sdk/cmdline-tools/latest/bin/sdkmanager.bat`;

// why: pure quoting logic with many cases, which the runner's surface could only reach on Windows.
describe("childLaunch", () => {
  it.each([
    ["linux", "/sdk/cmdline-tools/latest/bin/sdkmanager"],
    ["darwin", "/sdk/cmdline-tools/latest/bin/sdkmanager"],
    ["win32", String.raw`C:\Android\Sdk\platform-tools\adb.exe`],
  ] as const)("spawns anything but a Windows batch file as it is (%s)", (platform, command) => {
    expect(childLaunch(command, ["50%"], platform, "cmd.exe")).toEqual({
      command,
      args: ["50%"],
      windowsVerbatimArguments: false,
    });
  });

  it("runs a batch file through cmd.exe /d /s /c, with backslashes in its path", () => {
    expect(childLaunch(sdkmanager, ["--version"], "win32", "cmd.exe")).toEqual({
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        String.raw`"C:\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat ^"--version^""`,
      ],
      windowsVerbatimArguments: true,
    });
  });

  it("uses the ComSpec it is given, and matches .cmd in any case", () => {
    const launch = childLaunch(String.raw`C:\tools\AVDMANAGER.CMD`, [], "win32", "C:\\cmd.exe");

    expect(launch.command).toBe("C:\\cmd.exe");
    expect(launch.args.at(-1)).toBe(String.raw`"C:\tools\AVDMANAGER.CMD"`);
  });

  it.each([
    [
      "semicolons",
      "system-images;android-36;google_apis;x86_64",
      String.raw`^"system-images^;android-36^;google_apis^;x86_64^"`,
    ],
    ["a command separator", "x & calc", String.raw`^"x^ ^&^ calc^"`],
    ["a trailing backslash", "C:\\dir\\", String.raw`^"C:\dir\\^"`],
  ])("escapes an argument holding %s so cmd.exe reads it as text", (_case, argument, escaped) => {
    const line = childLaunch(String.raw`C:\t.bat`, [argument], "win32", "cmd.exe").args.at(-1);

    expect(line).toBe(`"C:\\t.bat ${escaped}"`);
  });

  it.each([
    ["a percent sign", "%PATH%"],
    ["a double quote", 'a"b'],
    ["a CRLF line break", "a\r\nb"],
    ["a bare carriage return", "a\rb"],
    ["a bare line feed", "a\nb"],
  ])("refuses to run a batch file with an argument holding %s", (_case, argument) => {
    expect(() => childLaunch(String.raw`C:\t.bat`, [argument], "win32", "cmd.exe")).toThrow(
      /cmd\.exe cannot pass to a batch file unchanged/,
    );
  });
});

// why: the launch a detached child gets is pure string work the runner's surface shows only on Windows.
describe("headlessLaunch", () => {
  it.each([
    ["linux", "/sdk/emulator/emulator"],
    ["darwin", "/sdk/emulator/emulator"],
  ] as const)("leaves a command off Windows as it is (%s)", (platform, command) => {
    const launch = { command, args: ["-avd", "x"], windowsVerbatimArguments: false };

    expect(headlessLaunch(launch, platform, String.raw`C:\Windows`)).toBe(launch);
  });

  it("runs an .exe under conhost.exe --headless from the system folder", () => {
    expect(
      headlessLaunch(
        {
          command: String.raw`D:\Android\Sdk\emulator\emulator.exe`,
          args: ["-avd", "simlock"],
          windowsVerbatimArguments: false,
        },
        "win32",
        String.raw`C:\Windows`,
      ),
    ).toEqual({
      command: String.raw`C:\Windows\System32\conhost.exe`,
      args: ["--headless", String.raw`D:\Android\Sdk\emulator\emulator.exe`, "-avd", "simlock"],
      windowsVerbatimArguments: false,
    });
  });
});

// why: the PowerShell that ends a wrapper's tree cannot run off Windows; its depth decides
// whether qemu (the emulator's child) is ended with the emulator.
describe("windowsKillScript", () => {
  it("ends the process and its children at depth 1, and their children too at depth 2", () => {
    expect(windowsKillScript(42, 1)).toContain("$grandchildren = @()");
    expect(windowsKillScript(42, 2)).toContain("ParentProcessId = $($c.ProcessId)");
    expect(windowsKillScript(42, 2)).toContain("Stop-Process -Id 42 -Force");
  });
});

it("loads the detached-program helper's runner in a standalone Node process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "simlock conhost "));
  const helperFile = join(directory, "helper.mjs");
  try {
    await writeFile(helperFile, helperSource);
    const result = await new NodeProcessRunner().run(
      process.execPath,
      helperArgs(helperFile, "load"),
      {
        timeoutMs: 10_000,
      },
    );

    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "NodeProcessRunner\n" });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

describe.runIf(process.platform === "win32")("NodeProcessRunner on Windows", () => {
  /**
   * why: a detached child of the daemon runs under a headless `conhost.exe` (#1759), so the child
   * Node holds is the wrapper; killing it must still end the program under it (the emulator) and
   * that program's child (qemu), and leave qemu's own child (netsimd) running.
   */
  it(
    "ends a detached killChildren child through its conhost wrapper: the program and its child, not the grandchild",
    { timeout: KILL_TEST_TIMEOUT_MS },
    async () => {
      const steps = new StepLog();
      await withStepReport(steps, async () => {
        await withProcessChain(
          { killChildren: true, outlivesCaller: true },
          async (handle, { child, grandchild }) => {
            handle.kill("SIGKILL");
            steps.mark("kill returned");

            await expect(handle.wait()).resolves.toMatchObject({ code: null });
            steps.mark("wait settled");
            await expect.poll(() => isAlive(child), { timeout: 10_000 }).toBe(false);
            steps.mark("child gone");
            expect(isAlive(grandchild)).toBe(true);
          },
          steps,
        );
      });
    },
  );

  /**
   * why: the SDK's Gradle-generated batch files test `"x%~1"`, collect `%*` into a variable and
   * expand it on the `java` line, so cmd.exe parses every argument there twice more; this script
   * reads its arguments with those same lines and prints what arrived.
   */
  it("passes every argument unchanged through a batch file that reads them the way the SDK's do", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock bat "));
    const printer = join(directory, "print-args.cjs");
    const script = join(directory, "forward args.bat");
    await writeFile(printer, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    await writeFile(
      script,
      [
        "@echo off",
        "set CMD_LINE_ARGS=",
        'if "x%~1" == "x" goto execute',
        "set CMD_LINE_ARGS=%*",
        ":execute",
        `"${process.execPath}" "${printer}" %CMD_LINE_ARGS%`,
        "",
      ].join("\r\n"),
    );
    const args = [
      "--install",
      "system-images;android-36;google_apis;x86_64",
      "with space",
      "x & echo injected",
      "C:\\trailing\\",
      "(paren) <angle> |pipe| ^caret! `tick`",
    ];
    try {
      const result = await new NodeProcessRunner().run(script, args, { timeoutMs: 10_000 });

      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual(args);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("ends what a batch file started when its run times out, not only the cmd.exe running it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock bat "));
    const pidFile = join(directory, "child.pid");
    const script = join(directory, "long running.bat");
    await writeFile(
      script,
      `@echo off\r\n"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)" "${pidFile}"\r\n`,
    );
    let childPid: number | undefined;
    try {
      const run = new NodeProcessRunner().run(script, [], { timeoutMs: 1_000 });
      await expect
        .poll(() => readFile(pidFile, "utf8").catch(() => ""), { timeout: 5_000 })
        .not.toBe("");
      childPid = Number(await readFile(pidFile, "utf8"));

      await expect(run).resolves.toMatchObject({ code: null });

      await expect.poll(() => isAlive(childPid ?? 0), { timeout: 5_000 }).toBe(false);
    } finally {
      if (childPid !== undefined && isAlive(childPid)) process.kill(childPid);
      await rm(directory, { force: true, recursive: true });
    }
  });

  /**
   * why: `emulator.exe` runs qemu as its child, and a kill that reached only the parent left qemu
   * running with the guest's RAM. The first emulator's qemu also starts the host's one
   * `netsimd.exe`, which every emulator's network goes through, so the grandchild here must
   * outlive the kill. Each process is `detached` because libuv otherwise puts it in a job
   * object that ends it with its parent, which neither `emulator.exe` nor qemu does.
   */
  it(
    "ends an .exe spawned with killChildren and its child, leaves its grandchild running, and reports no exit code",
    { timeout: KILL_TEST_TIMEOUT_MS },
    async () => {
      await withProcessChain({ killChildren: true }, async (handle, { child, grandchild }) => {
        handle.kill("SIGKILL");

        await expect(handle.wait()).resolves.toMatchObject({ code: null });
        await expect.poll(() => isAlive(child), { timeout: 10_000 }).toBe(false);
        expect(isAlive(grandchild)).toBe(true);
      });
    },
  );

  /**
   * why: an `adb` client can start the adb server as its child, and for a phone that is the
   * shared 5037 server, which a timed-out command must not take down with it.
   */
  it("kills an .exe spawned without killChildren alone, leaving its children running", async () => {
    await withProcessChain({}, async (handle, { child }) => {
      handle.kill("SIGKILL");

      await handle.wait();
      expect(isAlive(child)).toBe(true);
    });
  });

  /**
   * why: `conhost.exe --headless` ended at once on the NUL stdin `"ignore"` gives (#1920), so the
   * runner hands it a connected pipe pair (`HeadlessStdin`); this runs the real runner under the
   * real conhost and sees the program start and write to its log file.
   */
  it("starts the program of a file-logged detached child under conhost and lets it write to its log", async () => {
    const child = await startChild("start");
    try {
      await child.writes();
    } finally {
      await child.cleanUp();
    }
  });

  /**
   * why: the caller's ends of the pair are the only ones outside conhost; when the caller exits by
   * itself (nothing of its own keeps it running, so its ends never hold the event loop) or is
   * killed hard, they close, and conhost must go on running the program (the daemon's adb server
   * and emulators outlive a daemon restart). The helper is a plain Node process that loads the
   * production `NodeProcessRunner`, so the call that is tested is the one the daemon makes.
   */
  it.each([
    ["exits by itself", "exit"],
    ["is killed hard", "kill"],
  ] as const)(
    "keeps a file-logged detached program running and writing after the process that started it %s",
    async (_case, ending) => {
      const directory = await mkdtemp(join(tmpdir(), "simlock conhost "));
      const log = join(directory, "child.log");
      const pidFile = join(directory, "program.pid");
      const helperFile = join(directory, "helper.mjs");
      await writeFile(helperFile, helperSource);
      let helper: ProcessHandle | undefined;
      try {
        helper = new NodeProcessRunner().spawn(
          process.execPath,
          helperArgs(helperFile, ending, log, pidFile, loggingProgram),
          {},
        );
        await expect
          .poll(() => readFile(log, "utf8").catch(() => ""), { timeout: 10_000 })
          .toContain("tick");
        if (ending === "kill") helper.kill("SIGKILL");
        await expect(helper.wait()).resolves.toBeDefined();
        const before = (await readFile(log, "utf8")).length;

        await new Promise((resolve) => setTimeout(resolve, 3_000));

        const program = Number(await readFile(pidFile, "utf8"));
        expect(isAlive(program), "the program is still alive").toBe(true);
        expect((await readFile(log, "utf8")).length, "the program still writes").toBeGreaterThan(
          before,
        );
      } finally {
        helper?.kill("SIGKILL");
        await killProgram(pidFile);
        await rm(directory, { force: true, recursive: true });
      }
    },
    30_000,
  );

  /**
   * why: conhost holds the stdin pair's write end itself, so a child's program must still end with
   * conhost, whichever way conhost is ended; a stdin that never ended would leave an emulator
   * running after Simlock killed it.
   */
  it.each([
    ["through the handle", (child: Child): void => child.handle.kill("SIGKILL")],
    [
      "by its pid alone",
      (child: Child): void => {
        process.kill(child.handle.pid);
      },
    ],
  ] as const)(
    "ends the program of a file-logged detached child when its conhost is killed %s",
    async (_case, kill) => {
      const child = await startChild("kill");
      try {
        await child.writes();
        const program = await child.programPid();

        kill(child);

        await expect.poll(() => isAlive(program), { timeout: 10_000 }).toBe(false);
      } finally {
        await child.cleanUp();
      }
    },
    30_000,
  );

  /**
   * why: the stdin pair is shared by every child of the process, so ending one conhost must
   * close only its own copies of the pair and leave the other child's stdin open.
   */
  it("keeps one file-logged detached child running when another started in the same process is killed", async () => {
    const first = await startChild("first");
    let second: Child | undefined;
    try {
      await first.writes();
      // why: started after the first conhost is reading the shared stdin, so a shared handle that blocked a later start would hang here.
      second = await startChild("second");
      await second.writes();
      const firstProgram = await first.programPid();
      const secondProgram = await second.programPid();

      first.handle.kill("SIGKILL");

      await expect.poll(() => isAlive(firstProgram), { timeout: 10_000 }).toBe(false);
      const before = (await readFile(second.log, "utf8")).length;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(isAlive(secondProgram), "the other program is still alive").toBe(true);
      expect((await readFile(second.log, "utf8")).length, "the other still writes").toBeGreaterThan(
        before,
      );
    } finally {
      await first.cleanUp();
      await second?.cleanUp();
    }
  }, 40_000);

  it("reports a batch file's own exit code when kill comes after cmd.exe exited but a grandchild still holds its output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock bat "));
    const pidFile = join(directory, "grandchild.pid");
    const script = join(directory, "exits early.bat");
    await writeFile(
      script,
      `@echo off
start /b "" "${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 4000)" "${pidFile}"
exit /b 0
`,
    );
    let grandchildPid: number | undefined;
    try {
      const handle = new NodeProcessRunner({ exitDeferralCapMs: 10_000, exitGraceMs: 8_000 }).spawn(
        script,
        [],
      );
      await expect
        .poll(() => readFile(pidFile, "utf8").catch(() => ""), { timeout: 5_000 })
        .not.toBe("");
      grandchildPid = Number(await readFile(pidFile, "utf8"));
      await expect.poll(() => isAlive(handle.pid), { timeout: 5_000 }).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 200));

      handle.kill();

      await expect(handle.wait()).resolves.toMatchObject({ code: 0 });
    } finally {
      if (grandchildPid !== undefined && isAlive(grandchildPid)) process.kill(grandchildPid);
      await rm(directory, { force: true, recursive: true });
    }
  });
});

/**
 * why: the conhost kill test timed out on Windows CI with no sign of which step hung (#1920); each
 * step's elapsed milliseconds go into its failure message, so the CI log names the step.
 */
class StepLog {
  readonly #start = Date.now();
  readonly #marks: string[] = [];

  mark(step: string): void {
    this.#marks.push(`${step} +${String(Date.now() - this.#start)} ms`);
  }

  report(): string {
    return this.#marks.length === 0 ? "no step finished" : this.#marks.join(", ");
  }
}

// why: a killChildren kill waits up to 30 s for PowerShell (#1965), so these tests outlast the lane's 20 s.
const KILL_TEST_TIMEOUT_MS = 60_000;

// why: ends below the test's timeout, so a hang fails with the steps instead of vitest's bare timeout.
const STEP_REPORT_BUDGET_MS = 50_000;

async function withStepReport(steps: StepLog, body: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`the test did not finish in time; steps done: ${steps.report()}`));
    }, STEP_REPORT_BUDGET_MS);
  });
  try {
    await Promise.race([body(), expired]);
  } catch (error) {
    if (error instanceof Error && !error.message.includes("steps done:")) {
      error.message += `\nsteps done: ${steps.report()}`;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withProcessChain(
  options: ProcessRunOptions,
  use: (handle: ProcessHandle, pids: { child: number; grandchild: number }) => Promise<void>,
  steps?: StepLog,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "simlock exe "));
  const childPidFile = join(directory, "child.pid");
  const grandchildPidFile = join(directory, "grandchild.pid");
  const grandchild = `require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
  const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}, process.argv[2]], { detached: true, stdio: 'ignore' }); require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}, process.argv[1], process.argv[2]], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)`;
  let handle: ProcessHandle | undefined;
  const pids: number[] = [];
  try {
    handle = new NodeProcessRunner().spawn(
      process.execPath,
      ["-e", parent, childPidFile, grandchildPidFile],
      options,
    );
    steps?.mark("spawned");
    for (const file of [childPidFile, grandchildPidFile]) {
      await expect
        .poll(() => readFile(file, "utf8").catch(() => ""), { timeout: 10_000 })
        .not.toBe("");
      pids.push(Number(await readFile(file, "utf8")));
      steps?.mark(`${file === childPidFile ? "child" : "grandchild"} pid file read`);
    }
    await use(handle, { child: pids[0] ?? 0, grandchild: pids[1] ?? 0 });
  } finally {
    handle?.kill("SIGKILL");
    for (const pid of pids) if (isAlive(pid)) process.kill(pid);
    await rm(directory, { force: true, recursive: true });
  }
}

// why: a program that writes its pid, then one line to its stdout (the log file) every 200 ms.
const loggingProgram = `require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => process.stdout.write('tick\\n'), 200)`;

const runnerSource = fileURLToPath(new URL("./node-process-runner.ts", import.meta.url));

function helperArgs(helperFile: string, ...args: string[]): string[] {
  return ["--experimental-transform-types", "--no-warnings", helperFile, runnerSource, ...args];
}

// why: a plain Node process cannot import the runner's TypeScript with its `.js` specifiers; this
// resolves them to the `.ts` files, so the helper runs the production code, not a copy of its call.
// It starts the logging program as a detached child, as the daemon starts the adb server, and then
// leaves it: `exit` lets the helper end by itself, `kill` keeps it alive for the test to kill.
const helperSource = `import { register } from "node:module";
import { pathToFileURL } from "node:url";
const [runnerPath, ending, log, pidFile, program] = process.argv.slice(2);
register("data:text/javascript," + encodeURIComponent("export async function resolve(specifier, context, next) { if (specifier.startsWith('.') && specifier.endsWith('.js')) { try { return await next(specifier.slice(0, -3) + '.ts', context); } catch {} } return next(specifier, context); }"));
const { NodeProcessRunner } = await import(pathToFileURL(runnerPath).href);
if (ending === "load") {
  console.log(NodeProcessRunner.name);
} else {
  const runner = new NodeProcessRunner();
  let handle;
  for (let attempt = 0; handle === undefined; attempt += 1) {
    try {
      handle = runner.spawn(process.execPath, ["-e", program, pidFile], { outlivesCaller: true, stdio: { file: log } });
    } catch (error) {
      if (!error.pending || attempt > 200) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  handle.unref();
  if (ending === "kill") setInterval(() => {}, 1000);
}
`;

interface Child {
  readonly handle: ProcessHandle;
  readonly log: string;
  writes(): Promise<void>;
  programPid(): Promise<number>;
  cleanUp(): Promise<void>;
}

/** why: starts the logging program the way the daemon starts the adb server, waiting for the runner's stdin pair to open as a daemon's first spawn may have to. */
async function startChild(name: string): Promise<Child> {
  const directory = await mkdtemp(join(tmpdir(), "simlock conhost "));
  const log = join(directory, `${name}.log`);
  const pidFile = join(directory, `${name}.pid`);
  const runner = new NodeProcessRunner();
  let handle: ProcessHandle | undefined;
  await expect
    .poll(
      () => {
        try {
          handle = runner.spawn(process.execPath, ["-e", loggingProgram, pidFile], {
            outlivesCaller: true,
            stdio: { file: log },
          });
          return true;
        } catch (error) {
          if (error instanceof HeadlessStdinError && error.pending) return false;
          throw error;
        }
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  if (handle === undefined) throw new Error("the child did not start");
  const started = handle;
  return {
    handle: started,
    log,
    writes: async () => {
      await expect
        .poll(() => readFile(log, "utf8").catch(() => ""), { timeout: 10_000 })
        .toContain("tick");
    },
    programPid: async () => Number(await readFile(pidFile, "utf8")),
    cleanUp: async () => {
      started.kill("SIGKILL");
      await killProgram(pidFile);
      await rm(directory, { force: true, recursive: true });
    },
  };
}

async function killProgram(pidFile: string): Promise<void> {
  const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
  if (pid > 0 && isAlive(pid)) process.kill(pid);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
