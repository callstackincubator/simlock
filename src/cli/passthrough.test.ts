import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { allowRealProcesses } from "../test-support/real-processes.js";
import { runCopy, spawnPassthrough } from "./passthrough.js";

// why: `spawnPassthrough` hands the terminal to a real child process, which is what these tests start.
allowRealProcesses();

function nodeCommand(script: string, env: Readonly<Record<string, string>> = {}) {
  return { args: ["-e", script], command: process.execPath, env };
}

// why: Windows has no POSIX signals: a tool is ended outright and its exit code is not 128 plus a signal.
const signalTest = it.skipIf(process.platform === "win32");

const toolDirs: string[] = [];

// why: the tool writes `ready` once its handlers exist and ends 200 ms after the test removes it, so
// a signal never races the tool's start or its exit; the 15 s guard ends a tool a failed test orphaned.
function signalTool() {
  const dir = mkdtempSync(join(tmpdir(), "simlock-passthrough-"));
  toolDirs.push(dir);
  const ready = join(dir, "ready");
  const script = `const fs=require("node:fs");process.on("SIGINT",()=>process.exit(40));process.on("SIGTERM",()=>process.exit(41));fs.writeFileSync(${JSON.stringify(ready)},"");setTimeout(()=>process.exit(1),15000);const poll=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)}))return;clearInterval(poll);setTimeout(()=>process.exit(0),200)},20)`;
  const untilReady = () =>
    vi.waitFor(() => expect(existsSync(ready)).toBe(true), { interval: 10, timeout: 10_000 });
  return { ready, script, untilReady };
}

describe("spawnPassthrough", () => {
  const originalPort = process.env.ANDROID_ADB_SERVER_PORT;

  afterEach(() => {
    for (const dir of toolDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
    if (originalPort === undefined) delete process.env.ANDROID_ADB_SERVER_PORT;
    else process.env.ANDROID_ADB_SERVER_PORT = originalPort;
  });

  it("propagates the tool's own exit code", async () => {
    await expect(spawnPassthrough(nodeCommand("process.exit(42)"))).resolves.toBe(42);
  });

  signalTest(
    "reports a signalled tool the way a shell does rather than as a plain failure",
    async () => {
      // why: ^C on an interactive `simlock adb shell` has to be distinguishable from the tool
      // exiting 1 on its own; a fixed code would collapse the two.
      await expect(
        spawnPassthrough(nodeCommand("process.kill(process.pid, 'SIGTERM')")),
      ).resolves.toBe(128 + (constants.signals.SIGTERM ?? 0));
    },
  );

  it("lets the daemon's scoping win over a stale value already in the environment", async () => {
    // why: The merge order is the whole guarantee: a caller who exported this variable for an
    // earlier lease would otherwise aim the command at whichever server that names.
    process.env.ANDROID_ADB_SERVER_PORT = "5037";

    await expect(
      spawnPassthrough(
        nodeCommand("process.exit(process.env.ANDROID_ADB_SERVER_PORT === '5038' ? 7 : 8)", {
          ANDROID_ADB_SERVER_PORT: "5038",
        }),
      ),
    ).resolves.toBe(7);
  });

  it("keeps the caller's own environment, which the tool needs to find its SDK", async () => {
    await expect(
      spawnPassthrough(nodeCommand("process.exit(process.env.PATH ? 0 : 9)")),
    ).resolves.toBe(0);
  });

  it("leaves no signal handler behind after a tool exits, fails to start, or runs again", async () => {
    const counts = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = counts();

    await spawnPassthrough(nodeCommand("process.exit(0)"));
    expect(counts(), "after a successful command").toEqual(before);

    await expect(
      spawnPassthrough({ args: [], command: "simlock-no-such-tool", env: {} }),
    ).rejects.toThrow();
    expect(counts(), "after a spawn error").toEqual(before);

    await spawnPassthrough(nodeCommand("process.exit(0)"));
    expect(counts(), "after a repeated command").toEqual(before);
  });

  signalTest(
    "passes a SIGTERM on as SIGINT to `simctl io recordVideo`, the only signal it finalizes its file on",
    async () => {
      const { ready, script, untilReady } = signalTool();
      const known = new Set(process.listeners("SIGTERM"));
      const done = spawnPassthrough({
        args: ["-e", script, "io", "recordVideo"],
        command: process.execPath,
        env: {},
      });
      await untilReady();
      for (const listener of process.listeners("SIGTERM").filter((l) => !known.has(l))) {
        listener("SIGTERM");
      }
      rmSync(ready);
      expect(await done).toBe(40);
    },
  );

  signalTest(
    "forwards SIGINT to its tool only when stdin is not a terminal, and keeps a SIGINT listener either way, SIGTERM always forwarded",
    async () => {
      const { ready, script, untilReady } = signalTool();
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      // why: a signal is delivered to our own handler only, so other listeners of the test process never run.
      const deliver = async (isTTY: boolean, signal: "SIGINT" | "SIGTERM") => {
        Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: isTTY });
        const known = new Set(process.listeners(signal));
        const done = spawnPassthrough(nodeCommand(script));
        // why: the handlers are installed after the spawn's dynamic imports, and the tool installs its own before it writes `ready`.
        await untilReady();
        const ours = process.listeners(signal).filter((listener) => !known.has(listener));
        // why: without our listener Node's default ends the CLI on the signal, orphaning a tool that still has to flush.
        expect(
          ours,
          `${signal} listener installed (stdin terminal: ${String(isTTY)})`,
        ).toHaveLength(1);
        for (const listener of ours) listener(signal);
        rmSync(ready);
        return done;
      };
      try {
        expect(await deliver(false, "SIGINT"), "piped stdin: SIGINT forwarded").toBe(40);
        expect(await deliver(true, "SIGINT"), "terminal stdin: Ctrl-C comes from the tty").toBe(0);
        expect(await deliver(true, "SIGTERM"), "terminal stdin: SIGTERM forwarded").toBe(41);
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else Reflect.deleteProperty(process.stdin, "isTTY");
      }
    },
  );
});

describe("runCopy", () => {
  /** why: stands for an installed Simlock: its `dist/cli/main.js` is the script. */
  function copyThat(script: string): { readonly root: string; readonly seen: string } {
    const root = mkdtempSync(join(tmpdir(), "simlock-copy-"));
    toolDirs.push(root);
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "main.js"), script);
    return { root, seen: join(root, "seen") };
  }

  afterEach(() => {
    for (const dir of toolDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
  });

  it("runs the copy with this Node, the arguments, the environment it is given and nothing of this process, and answers its exit code", async () => {
    const { root, seen } = copyThat(
      `require("node:fs").writeFileSync(process.env.SEEN,JSON.stringify([process.execPath,process.argv.slice(2),process.env.SIMLOCK_SETUP_CONTINUED??null,process.env.OF_THIS_PROCESS??null]));process.exit(7)`,
    );
    process.env.OF_THIS_PROCESS = "1";
    try {
      const env = { PATH: process.env.PATH, SEEN: seen };
      expect(await runCopy(root, ["setup", "--json"], { env, continued: "installed" })).toBe(7);
    } finally {
      delete process.env.OF_THIS_PROCESS;
    }
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual([
      process.execPath,
      ["setup", "--json"],
      "installed",
      null,
    ]);
  });

  signalTest("hands on SIGTERM and SIGHUP, and ends when the copy has ended", async () => {
    for (const [signal, code] of [
      ["SIGTERM", 41],
      ["SIGHUP", 42],
    ] as const) {
      const { ready, script, untilReady } = signalTool();
      const { root } = copyThat(`process.on("SIGHUP",()=>process.exit(42));${script}`);
      const known = new Set(process.listeners(signal));
      const done = runCopy(root, [], { env: process.env });
      await untilReady();
      for (const listener of process.listeners(signal).filter((l) => !known.has(l))) {
        listener(signal);
      }
      rmSync(ready);
      expect(await done, signal).toBe(code);
    }
  });
});
