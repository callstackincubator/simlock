import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  exitCodeOf,
  ExecOutputDeliveryStalledError,
  NodeProcessRunner,
  ProcessSpawnError,
} from "./index.js";
import { ScriptedProcessRunner } from "./testing.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a process condition");
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
}

// why: a test that fakes `setTimeout` still polls on the real one.
const realSetTimeout = setTimeout;

function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// why: `run` takes a deadline on every call; one these children never reach.
const longDeadline = { timeoutMs: 30_000 };

// why: the wait for a child to start must outlast its delay on any host, so it is not the bound under test.
const childStartDeadlineMs = 30_000;

describe("ScriptedProcessRunner", () => {
  it("returns the scripted result for a matching invocation", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: { command: "simctl", args: ["list", "devices"] },
        result: { code: 0, stderr: "", stdout: "device list" },
      },
    ]);

    await expect(runner.run("simctl", ["list", "devices"])).resolves.toEqual({
      code: 0,
      stderr: "",
      stdout: "device list",
    });
    expect(runner.calls).toEqual([{ args: ["list", "devices"], command: "simctl", options: {} }]);
  });

  it("runs the onSpawn callback with the spawned args before the result settles", async () => {
    const seen: string[][] = [];
    const runner = new ScriptedProcessRunner([
      {
        match: { command: "tool", args: ["--out", /.*/] },
        onSpawn: (args) => {
          seen.push([...args]);
        },
        result: { code: 0, stderr: "", stdout: "" },
      },
    ]);

    const pending = runner.run("tool", ["--out", "/x.json"]);

    expect(seen).toEqual([["--out", "/x.json"]]);
    await expect(pending).resolves.toMatchObject({ code: 0 });
  });

  it("rejects unexpected invocations", () => {
    const runner = new ScriptedProcessRunner([]);

    expect(() => runner.spawn("adb", ["devices"])).toThrow("Unexpected process invocation");
  });

  it("matches command and argument patterns in FIFO order", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: { command: /simctl/, args: [/list/, "devices"] },
        result: { code: 0, stderr: "", stdout: "matched" },
      },
    ]);

    await expect(runner.run("xcrun-simctl", ["list", "devices"])).resolves.toMatchObject({
      stdout: "matched",
    });
  });

  it("resolves a hanging process after it is killed", async () => {
    const runner = new ScriptedProcessRunner([
      {
        hangs: true,
        match: { command: "emulator", args: ["@simlock"] },
      },
    ]);
    const process = runner.spawn("emulator", ["@simlock"]);

    const result = process.wait();
    process.kill("SIGTERM");

    await expect(result).resolves.toEqual({ code: null, stderr: "", stdout: "" });
  });
});

describe("ScriptedProcessRunner: spawnStreaming", () => {
  it("replays scripted chunks in order across both streams", async () => {
    const runner = new ScriptedProcessRunner([
      {
        chunks: [
          { chunk: "out-1", stream: "stdout" },
          { chunk: "err-1", stream: "stderr" },
          { chunk: "out-2", stream: "stdout" },
        ],
        match: { args: ["logcat"], command: "adb" },
        result: { code: 4, stderr: "", stdout: "" },
      },
    ]);
    const seen: string[] = [];

    const handle = runner.spawnStreaming("adb", ["logcat"], {
      onChunk: (stream, chunk) => {
        seen.push(`${stream}:${chunk}`);
      },
    });

    // why: The chunks are delivered one at a time, each awaited before the next -- so they land by
    // the time the command reports its exit, which is the ordering every consumer relies on.
    await expect(handle.wait()).resolves.toEqual({ code: 4, signal: null });
    expect(seen).toEqual(["stdout:out-1", "stderr:err-1", "stdout:out-2"]);
  });

  it("waits for a slow consumer before delivering the next chunk", async () => {
    // why: The scripted counterpart of pausing a real child's readable: a delivery that has not
    // resolved is a consumer that cannot take more yet, and nothing may run ahead of it.
    const runner = new ScriptedProcessRunner([
      {
        chunks: [
          { chunk: "one", stream: "stdout" },
          { chunk: "two", stream: "stdout" },
        ],
        match: { args: ["logcat"], command: "adb" },
      },
    ]);
    const seen: string[] = [];
    let releaseFirst!: () => void;
    const firstDelivered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const handle = runner.spawnStreaming("adb", ["logcat"], {
      onChunk: (_stream, chunk) => {
        seen.push(chunk);
        return seen.length === 1 ? firstDelivered : undefined;
      },
    });
    await Promise.resolve();
    expect(seen).toEqual(["one"]);

    releaseFirst();
    await handle.wait();
    expect(seen).toEqual(["one", "two"]);
  });

  it("models a child that ignores SIGTERM, so only SIGKILL settles it", async () => {
    const runner = new ScriptedProcessRunner([
      { hangs: true, ignoresSigterm: true, match: { args: ["logcat"], command: "adb" } },
    ]);
    const handle = runner.spawnStreaming("adb", ["logcat"], { onChunk: () => {} });
    let settled = false;
    void handle.wait().then(() => (settled = true));

    handle.kill("SIGTERM");
    await Promise.resolve();
    expect(settled).toBe(false);

    handle.kill("SIGKILL");
    await expect(handle.wait()).resolves.toEqual({ code: null, signal: "SIGKILL" });
  });

  it("records the invocation and settles a hanging command only when it is killed", async () => {
    const runner = new ScriptedProcessRunner([
      { hangs: true, match: { args: ["logcat"], command: "adb" } },
    ]);

    const handle = runner.spawnStreaming("adb", ["logcat"], {
      env: { PATH: "/usr/bin" },
      input: "y\n",
      onChunk: () => {},
    });
    expect(runner.calls).toEqual([
      { args: ["logcat"], command: "adb", options: { env: { PATH: "/usr/bin" }, input: "y\n" } },
    ]);

    const result = handle.wait();
    handle.kill("SIGKILL");
    await expect(result).resolves.toEqual({ code: null, signal: "SIGKILL" });
  });
});

describe("NodeProcessRunner: spawnStreaming", () => {
  it("stops reading a child while a delivery is pending, and resumes once it resolves", async () => {
    // why: ADR 0005 §19e end to end: "never buffered" only holds if the slow end can push back, so
    // a delivery that has not resolved pauses the child's stream. The child below writes far
    // more than a pipe buffer holds, so if this leaked the whole thing would arrive anyway.
    const runner = new NodeProcessRunner();
    const seen: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const handle = runner.spawnStreaming(
      process.execPath,
      [
        "-e",
        "const line = 'x'.repeat(16 * 1024);" +
          "for (let index = 0; index < 64; index += 1) process.stdout.write(line);",
      ],
      {
        onChunk: (_stream, chunk) => {
          seen.push(chunk);
          return seen.length === 1 ? blocked : undefined;
        },
      },
    );

    // why: The child may start late, so wait for its first chunk; only the pause after it is a fixed time.
    await waitUntil(() => seen.length > 0);
    // why: Long enough for an unpaused stream to have delivered the rest several times over.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toHaveLength(1);

    release();
    await handle.wait();
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.join("").length).toBe(64 * 16 * 1024);
  });

  it("rejects inputFailed with the bytes written when the input stream cannot be read to its end, and not when the child closes its stdin early", async () => {
    const runner = new NodeProcessRunner();
    const oneMiB = 1024 * 1024;
    const failingAfter = (bytes: number): ReadableStream<Uint8Array> => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= bytes) {
            controller.error(new Error("disk went away"));
            return;
          }
          controller.enqueue(new Uint8Array(Math.min(64 * 1024, bytes - sent)));
          sent += 64 * 1024;
        },
      });
    };
    const drainingChild = [
      "-e",
      "process.stdin.on('data', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1_000)",
    ];

    for (const bytes of [oneMiB, 0]) {
      let childReady = false;
      const handle = runner.spawnStreaming(process.execPath, drainingChild, {
        inputStream: failingAfter(bytes),
        onChunk: () => {
          childReady = true;
        },
      });
      // why: the 1 s bound below is for the failure to surface, not for the child to start.
      await waitUntil(() => childReady, childStartDeadlineMs);
      const outcome = await Promise.race([
        handle.inputFailed?.catch((error: unknown) => error),
        new Promise((resolve) => setTimeout(() => resolve("no failure"), 1_000)),
      ]);
      handle.kill("SIGKILL");
      await handle.wait();
      expect(outcome).toMatchObject({ bytesWritten: bytes });
    }

    let cancelled = false;
    let chunks = 0;
    const early = runner.spawnStreaming(process.execPath, ["-e", "process.exit(0)"], {
      inputStream: new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          chunks += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
      }),
      onChunk: () => {},
    });
    let failed = false;
    early.inputFailed?.catch(() => {
      failed = true;
    });
    expect((await early.wait()).code).toBe(0);
    await waitUntil(() => cancelled);
    await new Promise((resolve) => setImmediate(resolve));
    expect(failed).toBe(false);
    expect(chunks).toBeGreaterThan(0);
  });

  it("does not settle wait() while a chunk's delivery is still pending past the exit grace window, even though a real pipe already delivered what the child wrote after it", async () => {
    // why: The defect this guards: a paused readable never emits `close`, so the exit-to-close
    // grace window used to treat "quiet because we paused it" the same as "quiet because the
    // child is gone" and settled `wait()` while a chunk still sat undelivered. Round 4's test-
    // title finding: the second chunk here ("before-exit-B") is *not* what proves the guard --
    // a real OS pipe drains whatever it already held once the child exits, pause or not (see
    // `NodeStreamingProcessHandle`'s own doc comment), so `seen` already holds both chunks well
    // before `releaseFirst()` is ever called; the assertion below confirms exactly that. What
    // the guard actually protects is `wait()` refusing to settle while the *first* chunk's
    // delivery is still unresolved, regardless of what a chatty pipe delivered around it.
    const runner = new NodeProcessRunner({ exitGraceMs: 100 });
    const seen: string[] = [];
    let releaseFirst!: () => void;
    const firstDelivery = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const handle = runner.spawnStreaming(
      process.execPath,
      [
        "-e",
        "process.stdout.write('before-exit-A');" +
          "setTimeout(() => { process.stdout.write('before-exit-B'); process.exit(0); }, 20);",
      ],
      {
        onChunk: (_stream, chunk) => {
          seen.push(chunk);
          return seen.length === 1 ? firstDelivery : undefined;
        },
      },
    );

    // why: The child may start late; its exit is where the 100 ms grace window starts.
    await waitUntil(() => seen.join("") === "before-exit-Abefore-exit-B" && !isAlive(handle.pid));
    // why: 400 ms is comfortably past the child's own exit (20ms) and past the exit-to-close grace window
    // (100ms here) the old code settled on, while the first chunk's delivery is deliberately still
    // unresolved.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(seen.join("")).toBe("before-exit-Abefore-exit-B");
    let settledEarly = false;
    void handle.wait().then(() => {
      settledEarly = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      settledEarly,
      "wait() settled while a chunk's delivery was still pending -- its output, and anything the child wrote after it, may have been dropped silently",
    ).toBe(false);

    releaseFirst();
    const result = await handle.wait();

    expect(result.code).toBe(0);
    expect(seen.join("")).toBe("before-exit-Abefore-exit-B");
  }, 10_000);

  it("rejects wait() instead of silently truncating when a chunk's delivery never resolves after exit", async () => {
    // why: The deferral this handle allows for an outstanding delivery is not unbounded -- but
    // reaching that bound with a delivery still stuck must not look like a clean exit. A
    // caller that got `{ exitCode: 0 }` here would have no way to know the command's output
    // was incomplete; a rejection is the visible failure ADR 0005 §19e's "streamed, never
    // buffered" requires instead.
    const runner = new NodeProcessRunner({ exitDeferralCapMs: 100 });
    const seen: string[] = [];

    const handle = runner.spawnStreaming(
      process.execPath,
      ["-e", "process.stdout.write('stuck'); process.exit(0);"],
      {
        onChunk: (_stream, chunk) => {
          seen.push(chunk);
          return new Promise<void>(() => {
            // why: Never resolves: models a consumer (an SSE write, a socket write) whose
            // backpressure never clears.
          });
        },
      },
    );

    const error = await handle.wait().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExecOutputDeliveryStalledError);
    expect((error as Error).message).toContain("still unresolved 100ms later");
    expect(seen).toEqual(["stuck"]);
  }, 10_000);

  it("forwards chunks as they arrive and reports the child's exit code", async () => {
    const runner = new NodeProcessRunner();
    const seen: Array<{ stream: string; chunk: string }> = [];

    const handle = runner.spawnStreaming(
      process.execPath,
      ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 5;"],
      {
        onChunk: (stream, chunk) => {
          seen.push({ chunk, stream });
        },
      },
    );
    const result = await handle.wait();

    expect(result.code).toBe(5);
    expect(seen.filter((entry) => entry.stream === "stdout").map((entry) => entry.chunk)).toEqual([
      "out",
    ]);
    expect(seen.filter((entry) => entry.stream === "stderr").map((entry) => entry.chunk)).toEqual([
      "err",
    ]);
  });

  it("settles wait() on the close of the child's pipe, without waiting out the exit grace window", async () => {
    // why: a grace far longer than the bound below: only `close` can settle in time.
    const runner = new NodeProcessRunner({ exitGraceMs: 30_000 });

    const handle = runner.spawnStreaming(process.execPath, ["-e", "process.exitCode = 4"], {
      onChunk: () => {},
    });
    // why: the 3 s bound below is for `close` to settle wait(), not for the child to start.
    await waitUntil(() => !isAlive(handle.pid), childStartDeadlineMs);
    const outcome = await Promise.race([
      handle.wait(),
      new Promise<"not settled within 3 s">((resolve) => {
        setTimeout(() => resolve("not settled within 3 s"), 3_000).unref();
      }),
    ]);

    expect(outcome).toEqual({ code: 4, signal: null });
  });

  it("does not crash the process when onChunk throws synchronously -- treated as a failed delivery instead", async () => {
    // why: nothing stops a transport's `onChunk` from throwing synchronously, and inside a `data`
    // listener that is an uncaughtException that takes the daemon down; a `process.on
    // ("uncaughtException", ...)` listener is the only way to see it without taking this process
    // down, so it is registered here and removed in `finally` whatever the outcome.
    const uncaught: unknown[] = [];
    const onUncaughtException = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaughtException);

    try {
      const runner = new NodeProcessRunner();
      const handle = runner.spawnStreaming(
        process.execPath,
        ["-e", "process.stdout.write('boom'); process.exit(0);"],
        {
          onChunk: () => {
            throw new Error("onChunk threw synchronously");
          },
        },
      );

      const result = await handle.wait();
      expect(result.code).toBe(0);
    } finally {
      process.off("uncaughtException", onUncaughtException);
    }

    expect(uncaught).toEqual([]);
  }, 10_000);

  it("writes `input` to the child's stdin and then closes it", async () => {
    // why: ADR 0005 §19c's one-shot stdin: the child sees the string and then EOF, which is what
    // lets a line-oriented command that reads stdin finish at all.
    const runner = new NodeProcessRunner();
    let stdout = "";

    const handle = runner.spawnStreaming(
      process.execPath,
      ["-e", "process.stdin.on('data', (d) => process.stdout.write(`saw:${d}`));"],
      {
        input: "hello",
        onChunk: (_stream, chunk) => {
          stdout += chunk;
        },
      },
    );
    await handle.wait();

    expect(stdout).toBe("saw:hello");
  });

  it("kills the child's whole process group, so a signalled command reports one", async () => {
    const runner = new NodeProcessRunner();

    const handle = runner.spawnStreaming(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], {
      onChunk: () => {},
    });
    handle.kill("SIGKILL");

    const result = await handle.wait();
    expect(result.code).toBeNull();
    expect(exitCodeOf(result)).toBeGreaterThan(128);
  });

  it("does not signal a process group once the child has already exited (round 4 hardening)", async () => {
    // why: `killProcessTree` calls `process.kill(-pid, signal)` directly, bypassing
    // `ChildProcess.kill`'s own "already exited" guard. `wait()` can be deferred up to
    // `EXIT_TO_CLOSE_MAX_DEFERRAL_MS` past the real `exit` event (a chatty grandchild, a
    // stalled delivery), and Node frees a reaped pid for the kernel to recycle once it has
    // been waited on -- so a timeout firing in that window used to risk signalling a process
    // group the kernel had already handed to an unrelated process. Guarded on
    // `child.exitCode`/`child.signalCode`, both still `null` only while genuinely running.
    const runner = new NodeProcessRunner();
    const killSpy = vi.spyOn(process, "kill");

    try {
      const handle = runner.spawnStreaming(process.execPath, ["-e", "process.exit(0)"], {
        onChunk: () => {},
      });
      const result = await handle.wait();
      expect(result.code).toBe(0);

      handle.kill("SIGTERM");

      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  // why: off Windows a `killChildren` kill signals the child's pid alone (process-tree-kill.ts:112),
  // so a child that answers SIGTERM with its own exit code keeps reporting it.
  it.skipIf(process.platform === "win32")(
    "reports the exit code of a killChildren child that exits on SIGTERM",
    async () => {
      const handle = new NodeProcessRunner().spawn(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => process.exit(7)); console.log('ready'); setInterval(() => {}, 1_000)",
        ],
        { killChildren: true },
      );
      for await (const line of handle.stdout) if (line === "ready") break;

      handle.kill("SIGTERM");

      await expect(handle.wait()).resolves.toMatchObject({ code: 7 });
    },
  );

  // why: off Windows the `emulator` launcher execs qemu, so the spawned pid is qemu, and the
  // first emulator's qemu starts the host's one `netsimd` as its own child, in its process group.
  // Every emulator's network goes through that `netsimd`, so killing one emulator must not end it.
  it.skipIf(process.platform === "win32")(
    "ends a child spawned with killChildren and leaves the process it started running",
    async () => {
      const handle = new NodeProcessRunner().spawn(
        process.execPath,
        [
          "-e",
          "const { spawn } = require('node:child_process');" +
            "const shared = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
            "console.log(String(shared.pid));" +
            "setInterval(() => {}, 1000);",
        ],
        { killChildren: true },
      );
      let sharedPid: number | undefined;
      try {
        for await (const line of handle.stdout) {
          sharedPid = Number(line);
          break;
        }
        expect(Number.isInteger(sharedPid)).toBe(true);

        handle.kill("SIGKILL");

        await expect(handle.wait()).resolves.toMatchObject({ code: null });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(isAlive(sharedPid ?? 0)).toBe(true);
      } finally {
        if (sharedPid !== undefined && isAlive(sharedPid)) process.kill(sharedPid, "SIGKILL");
      }
    },
  );

  // why: sudo finds its password prompt and an earlier approval through the caller's terminal, and a
  // child in a session of its own has no terminal. `ps` prints the group; the session follows it here.
  it.skipIf(process.platform === "win32")(
    "a keepsTerminal child stays in the caller's process group, any other child leads its own, and killing it leaves the caller running",
    async () => {
      const runner = new NodeProcessRunner();
      const groupOf = async (pid: number): Promise<number> =>
        Number(
          (await runner.run("ps", ["-o", "pgid=", "-p", String(pid)], longDeadline)).stdout.trim(),
        );
      const idle = ["-e", "console.log('ready'); setInterval(() => {}, 1_000)"];
      const kept = runner.spawn(process.execPath, idle, { keepsTerminal: true });
      const own = runner.spawn(process.execPath, idle);
      try {
        for (const handle of [kept, own])
          for await (const line of handle.stdout) if (line === "ready") break;

        expect(await groupOf(kept.pid)).toBe(await groupOf(process.pid));
        expect(await groupOf(own.pid)).toBe(own.pid);
      } finally {
        kept.kill("SIGKILL");
        own.kill("SIGKILL");
      }
      await expect(kept.wait()).resolves.toMatchObject({ code: null });
    },
  );

  it.skipIf(process.platform === "win32")(
    "a child that ignores the terminal's signals lives through both, keeps its arguments, its group and its pid, and still ends at its time limit",
    async () => {
      const runner = new NodeProcessRunner();
      const shielded = { keepsTerminal: true, ignoresTerminalSignals: true } as const;
      // why: `sleep` keeps the signals it was started with; Node would reset them for itself.
      const child = runner.spawn(
        "/bin/sh",
        ["-c", 'echo "$$ $1"; exec sleep 30', "x", "a b $HOME"],
        shielded,
      );
      const plain = runner.spawn("/bin/sh", ["-c", "echo ready; exec sleep 30"], {
        keepsTerminal: true,
      });
      let first = "";
      for await (const line of child.stdout) {
        first = line;
        break;
      }
      for await (const line of plain.stdout) if (line === "ready") break;
      expect(first).toBe(`${String(child.pid)} a b $HOME`);
      for (const signal of ["SIGINT", "SIGHUP"] as const) process.kill(child.pid, signal);
      process.kill(plain.pid, "SIGINT");
      await expect(plain.wait()).resolves.toMatchObject({ code: null, signal: "SIGINT" });
      expect(process.kill(child.pid, 0)).toBe(true);
      child.kill("SIGTERM");
      const ended = await child.wait();
      expect(ended).toMatchObject({ code: null, signal: "SIGTERM" });
      expect(ended.endedBy).toBeUndefined();
      const late = await runner.run("sleep", ["30"], { ...shielded, timeoutMs: 50 });
      expect(late).toMatchObject({ code: null, endedBy: "timeout" });
    },
  );

  it("kills the grandchildren too, because the signal goes to the process group", async () => {
    // why: The reason `kill` signals `-pid` rather than the child: a tool that forks (an
    // `adb`/`emulator` wrapper script, `simctl spawn`) leaves the work in a *grandchild*, and a
    // timeout that reaped only the direct child would leave that running with nothing left to
    // reap it. Verified against a real grandchild rather than asserted from the code: with the
    // group kill removed, the grandchild below survives and this fails.
    const runner = new NodeProcessRunner();
    let stdout = "";

    const handle = runner.spawnStreaming(
      process.execPath,
      [
        "-e",
        // why: The parent prints the grandchild's pid, then both sit still. `detached` on the
        // grandchild puts it in this group but out of the parent's own reach, which is the
        // case that matters.
        "const { spawn } = require('node:child_process');" +
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
          "process.stdout.write(String(child.pid));" +
          "setInterval(() => {}, 1000);",
      ],
      {
        onChunk: (_stream, chunk) => {
          stdout += chunk;
        },
      },
    );

    await waitUntil(() => stdout !== "");
    const grandchildPid = Number(stdout.trim());
    expect(Number.isInteger(grandchildPid)).toBe(true);

    handle.kill("SIGKILL");
    await handle.wait();
    await waitUntil(() => !isAlive(grandchildPid));
    expect(isAlive(grandchildPid)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "a SIGTERM that ends the child also ends a grandchild that ignores SIGTERM",
    async () => {
      let stdout = "";
      const handle = new NodeProcessRunner().spawnStreaming(
        process.execPath,
        [
          "-e",
          "const { spawn } = require('node:child_process');" +
            "spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'inherit', 'ignore'] });" +
            "setInterval(() => {}, 1000);",
        ],
        {
          onChunk: (_stream, chunk) => {
            stdout += chunk;
          },
        },
      );
      await waitUntil(() => stdout !== "");
      const grandchildPid = Number(stdout);
      expect(isAlive(grandchildPid)).toBe(true);

      handle.kill("SIGTERM");

      await expect(handle.wait()).resolves.toMatchObject({ signal: "SIGTERM" });
      await waitUntil(() => !isAlive(grandchildPid));
      expect(isAlive(grandchildPid)).toBe(false);
    },
  );

  it("reports a spawn that never produced a process, like `spawn` does", async () => {
    const runner = new NodeProcessRunner();

    expect(() =>
      runner.spawnStreaming("/nonexistent/simlock-adb", [], { onChunk: () => {} }),
    ).toThrow(ProcessSpawnError);
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe("NodeProcessRunner", () => {
  it("captures stdout, stderr, and the exit code", async () => {
    const runner = new NodeProcessRunner();

    await expect(
      runner.run(
        process.execPath,
        [
          "-e",
          "process.stdout.write('standard out'); process.stderr.write('standard error'); process.exit(7)",
        ],
        longDeadline,
      ),
    ).resolves.toEqual({
      code: 7,
      stderr: "standard error",
      stdout: "standard out",
    });
  });

  it.each([
    { existing: undefined, expected: "out-line\nerr-line\n" },
    { existing: "kept\n", expected: "kept\nout-line\nerr-line\n" },
  ])(
    "appends a child's stdout and stderr to a { file } stdio (existing $existing)",
    async ({ existing, expected }) => {
      const dir = mkdtempSync(join(tmpdir(), "simlock-runner-"));
      const file = join(dir, "child.log");
      try {
        if (existing !== undefined) writeFileSync(file, existing);

        const handle = new NodeProcessRunner().spawn(
          process.execPath,
          ["-e", "process.stdout.write('out-line\\n', () => process.stderr.write('err-line\\n'))"],
          { stdio: { file } },
        );
        await handle.wait();

        expect(readFileSync(file, "utf8")).toBe(expected);
        if (existing === undefined && process.platform !== "win32") {
          expect(statSync(file).mode & 0o777).toBe(0o600);
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  it("captures nothing and ends its line streams when output is ignored", async () => {
    const runner = new NodeProcessRunner();

    const handle = runner.spawn(
      process.execPath,
      ["-e", "process.stdout.write('noise'); process.stderr.write('more noise'); process.exit(0)"],
      { stdio: "ignore" },
    );
    const lines: string[] = [];
    for await (const line of handle.stdout) {
      lines.push(line);
    }

    expect(lines).toEqual([]);
    expect(handle.pid).toBeGreaterThan(0);
    await expect(handle.wait()).resolves.toEqual({ code: 0, stderr: "", stdout: "" });
  });

  it("still kills a process whose output is ignored", async () => {
    const runner = new NodeProcessRunner();

    const handle = runner.spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], {
      stdio: "ignore",
    });
    handle.kill("SIGKILL");

    await expect(handle.wait()).resolves.toMatchObject({ stderr: "", stdout: "" });
  });

  it("reports a spawn that never produced a process instead of crashing the daemon", async () => {
    // why: Node reports a failed spawn by emitting `error` asynchronously, and an `error` with no
    // listener ends the process outright -- no catch can help. So the listener is attached
    // before anything throws, and the failure comes back as something a caller can handle:
    // an `adb` that is not executable, `ETXTBSY` mid-update, or `EAGAIN` under the memory
    // pressure of several running emulators must cost the Android driver, not the daemon.
    const runner = new NodeProcessRunner();

    expect(() => runner.spawn("/nonexistent/simlock-adb", ["-P", "5038"])).toThrow(
      ProcessSpawnError,
    );

    // why: Past the tick the `error` event would arrive on: still here, still able to assert.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(runner.run("/nonexistent/simlock-adb", [], longDeadline)).rejects.toBeInstanceOf(
      ProcessSpawnError,
    );
  });

  it("the admission command runs as a real child process with the request on stdin", async () => {
    const runner = new NodeProcessRunner();
    const echo = "process.stdin.pipe(process.stdout)";
    // why: a child that is not killed leaves on its own after 3 s, so a missing kill fails an assertion instead of the test timing out.
    const lingers = "setInterval(() => {}, 1_000); setTimeout(() => process.exit(0), 3_000)";
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const outcomes = {
      aborted: await runner.run(process.execPath, ["-e", lingers], {
        ...longDeadline,
        signal: controller.signal,
      }),
      answer: await runner.run(process.execPath, ["-e", echo], {
        ...longDeadline,
        input: '{"a":1}\n',
      }),
      exit1: await runner.run(process.execPath, ["-e", "process.exit(1)"], {
        ...longDeadline,
        input: "{}\n",
      }),
      timeout: await runner.run(process.execPath, ["-e", lingers], { timeoutMs: 100 }),
      tooMuchOutput: await runner.run(
        process.execPath,
        ["-e", `process.stdout.write('x'.repeat(70_000)); ${lingers}`],
        { ...longDeadline, maxStdoutBytes: 65_536 },
      ),
    };

    expect(outcomes.answer).toEqual({ code: 0, stderr: "", stdout: '{"a":1}\n' });
    expect(outcomes.exit1).toMatchObject({ code: 1 });
    expect(outcomes.exit1.endedBy).toBeUndefined();
    expect(outcomes.timeout).toMatchObject({ code: null, endedBy: "timeout" });
    expect(outcomes.tooMuchOutput).toMatchObject({ code: null, endedBy: "output-limit" });
    expect(outcomes.aborted).toMatchObject({ code: null, endedBy: "aborted" });
    // why: Windows has no signals, so a process that kills itself there exits with code 1.
    if (process.platform !== "win32") {
      const killedFromOutside = await runner.run(
        process.execPath,
        ["-e", "process.kill(process.pid, 'SIGKILL')"],
        longDeadline,
      );
      expect(killedFromOutside).toMatchObject({ code: null, signal: "SIGKILL" });
      expect(killedFromOutside.endedBy).toBeUndefined();
    }
    await expect(
      runner.run("/nonexistent/simlock-policy", [], { ...longDeadline, input: "{}\n" }),
    ).rejects.toBeInstanceOf(ProcessSpawnError);
  });

  it.each([
    { deadline: "its timeoutMs", timeoutMs: 100 },
    { deadline: "once when its timeoutMs is 0", timeoutMs: 0 },
    { deadline: "once when its timeoutMs is Infinity", timeoutMs: Infinity },
  ])("run ends a child that never exits, at $deadline", async ({ timeoutMs }) => {
    const runner = new NodeProcessRunner();

    // why: the child exits on its own after 2 s, so a run with no deadline fails on the assertion instead of waiting out vitest's timeout.
    const outcome = await runner.run(
      process.execPath,
      ["-e", "setTimeout(() => process.exit(0), 2_000)"],
      { timeoutMs },
    );

    expect(outcome).toMatchObject({ code: null, endedBy: "timeout", signal: "SIGTERM" });
  });

  // why: real end-to-end coverage of the SIGTERM -> SIGKILL escalation: a child that handles
  // SIGTERM without exiting survives the first signal, so the run only ends if the follow-up
  // SIGKILL lands once the grace elapses. The test's clock is fake and moves only after the child
  // logs that it is ready and that it handled SIGTERM, so a slow start cannot let SIGTERM kill it.
  // Windows ends a process on any signal, so the SIGTERM already ends the child there.
  it.skipIf(process.platform === "win32")(
    "escalates to SIGKILL when a timed-out process ignores SIGTERM, one configured grace after SIGTERM",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "simlock-sigkill-"));
      const log = join(dir, "log");
      const killSpy = vi.spyOn(process, "kill");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const runner = new NodeProcessRunner({ sigkillGraceMs: 250 });
        // why: the child exits on its own after 4 s, so a missing SIGKILL fails on the assertion.
        const outcome = runner.run(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs"); process.on("SIGTERM", () => fs.appendFileSync(${JSON.stringify(log)}, " SIGTERM")); setInterval(() => {}, 1_000); setTimeout(() => process.exit(0), 4_000); fs.appendFileSync(${JSON.stringify(log)}, "ready")`,
          ],
          { timeoutMs: 100 },
        );
        await waitUntil(() => readLog(log) === "ready");

        vi.advanceTimersByTime(100);
        await waitUntil(() => readLog(log) === "ready SIGTERM");
        vi.advanceTimersByTime(249);
        expect(killSpy.mock.calls.map(([, signal]) => signal)).toEqual(["SIGTERM"]);

        vi.advanceTimersByTime(1);
        expect(await outcome).toMatchObject({
          code: null,
          signal: "SIGKILL",
          stderr: "",
          stdout: "",
        });
      } finally {
        vi.useRealTimers();
        killSpy.mockRestore();
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  // why: the exit grace is a timer in the runner, so these two tests run it on a fake clock:
  // a real one would also count the time a loaded host takes to start the child or the
  // grandchild. Only `setTimeout`, `clearTimeout` and `Date` are faked; the children are real.
  // Each grandchild exits on its own after 30 s, so a failed test leaves nothing running.
  async function untilGraceIsArmed(): Promise<void> {
    // why: no real-time bound: a grace that is never armed ends in vitest's own timeout, which a
    // slow host cannot trip on a correct runner.
    while (vi.getTimerCount() === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async function settledAfter(handle: { wait(): Promise<unknown> }, ms: number): Promise<boolean> {
    let settled = false;
    void handle.wait().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(ms);
    await new Promise((resolve) => setImmediate(resolve));
    return settled;
  }

  function killQuietly(pid: number | undefined): void {
    if (pid === undefined) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // why: Already gone by the time we get here.
    }
  }

  it("settles wait() when a detached grandchild keeps the stdio pipe open after the process exits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const dir = mkdtempSync(join(tmpdir(), "simlock-runner-"));
    const runner = new NodeProcessRunner({ exitGraceMs: 100 });
    // why: The child waits for the test's `go` file before it exits, so the runner has already
    // captured the pid line when `exit` arrives. Under load `exit` can otherwise come first,
    // and the late chunk restarts the grace window -- correct behaviour, but it moves the
    // moment this test asserts on.
    // why: The child forks its own detached grandchild that inherits our pipe's write
    // end, prints the grandchild's pid, then exits once the `go` file exists -- reproducing the
    // real defect, where a surviving grandchild silences `close` even though the
    // process wait() is meant to be waiting for is already gone.
    const handle = runner.spawn(process.execPath, [
      "-e",
      `
          const { spawn } = require("node:child_process");
          const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
            detached: true,
            stdio: "inherit",
          });
          grandchild.unref();
          require("node:fs").writeSync(1, String(grandchild.pid) + "\\n");
          setInterval(() => {
            if (require("node:fs").existsSync(${JSON.stringify(join(dir, "go"))})) process.exit(3);
          }, 5);
        `,
    ]);

    let grandchildPid: number | undefined;
    try {
      const lines = handle.stdout[Symbol.asyncIterator]();
      grandchildPid = Number((await lines.next()).value);
      writeFileSync(join(dir, "go"), "");
      await untilGraceIsArmed();

      expect(await settledAfter(handle, 99), "settled before the 100 ms exit grace ended").toBe(
        false,
      );
      expect(await settledAfter(handle, 1), "wait() did not settle once the exit grace ended").toBe(
        true,
      );
      expect(await handle.wait()).toMatchObject({ code: 3 });
    } finally {
      vi.useRealTimers();
      killQuietly(handle.pid);
      killQuietly(grandchildPid);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps waiting while output is still arriving after the process exits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const dir = mkdtempSync(join(tmpdir(), "simlock-runner-"));
    const runner = new NodeProcessRunner({ exitGraceMs: 300 });
    // why: same shape as above, but the pipe is still delivering when the process goes:
    // the grandchild prints `chunk-n` once the test creates file `n`, six chunks, then goes
    // quiet. Settling on a bare post-exit timer would cut the capture off at
    // the first chunk -- a truncated capture surfaces later as a parse error, far
    // from its cause -- so the window has to restart while output keeps arriving.
    const grandchildSource = `
      const { existsSync } = require("node:fs");
      const dir = process.argv[1];
      let n = 0;
      setTimeout(() => process.exit(0), 30_000);
      const t = setInterval(() => {
        if (!existsSync(dir + "/" + n)) return;
        console.log("chunk-" + n);
        if (++n === 6) clearInterval(t);
      }, 5);
    `;
    const handle = runner.spawn(process.execPath, [
      "-e",
      `
          const { spawn } = require("node:child_process");
          const grandchild = spawn(
            process.execPath,
            ["-e", ${JSON.stringify(grandchildSource)}, ${JSON.stringify(dir)}],
            { detached: true, stdio: "inherit" },
          );
          grandchild.unref();
          require("node:fs").writeSync(1, String(grandchild.pid) + "\\n");
          process.exit(0);
        `,
    ]);

    let grandchildPid: number | undefined;
    try {
      const lines = handle.stdout[Symbol.asyncIterator]();
      grandchildPid = Number((await lines.next()).value);
      await untilGraceIsArmed();

      for (let n = 0; n < 6; n++) {
        writeFileSync(join(dir, String(n)), "");
        expect((await lines.next()).value).toBe(`chunk-${String(n)}`);
        const settledEarly = await settledAfter(handle, 300);
        expect(settledEarly, `capture was cut off after chunk-${String(n)}`).toBe(false);
      }
      expect(await settledAfter(handle, 299), "settled before a quiet exit grace ended").toBe(
        false,
      );
      expect(
        await settledAfter(handle, 1),
        "wait() did not settle once the output stopped for the exit grace",
      ).toBe(true);
      const result = await handle.wait();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("chunk-5");
    } finally {
      vi.useRealTimers();
      killQuietly(handle.pid);
      killQuietly(grandchildPid);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("NodeProcessRunner: line ends", () => {
  // why: Writes each argument as its own chunk, 50 ms apart, so a test controls where one chunk
  // ends and the next begins.
  const writeChunks =
    "const parts = process.argv.slice(1); let i = 0;" +
    "const next = () => { if (i === parts.length) return; process.stdout.write(parts[i++]); setTimeout(next, 50); };" +
    "next();";

  async function linesOf(lines: AsyncIterable<string>): Promise<string[]> {
    const read: string[] = [];
    for await (const line of lines) read.push(line);
    return read;
  }

  it('ends a line at each bare carriage return on stdout and stderr with lineEnd "carriage-return-too", and still yields an unended last line', async () => {
    const handle = new NodeProcessRunner().spawn(
      process.execPath,
      ["-e", "process.stdout.write('10%\\r20%\\r30%\\n'); process.stderr.write('a\\rb')"],
      { lineEnd: "carriage-return-too" },
    );

    const [stdout, stderr] = await Promise.all([linesOf(handle.stdout), linesOf(handle.stderr)]);

    expect(stdout).toEqual(["10%", "20%", "30%"]);
    expect(stderr).toEqual(["a", "b"]);
  });

  it("keeps a bare carriage return inside the line by default", async () => {
    const handle = new NodeProcessRunner().spawn(process.execPath, [
      "-e",
      "process.stdout.write('10%\\r20%\\r30%\\n')",
    ]);

    expect(await linesOf(handle.stdout)).toEqual(["10%\r20%\r30%"]);
  });

  it.each(["newline", "carriage-return-too"] as const)(
    "reads a \\r\\n pair as one line end, not an empty line, with lineEnd %s",
    async (lineEnd) => {
      const handle = new NodeProcessRunner().spawn(
        process.execPath,
        ["-e", "process.stdout.write('a\\r\\nb\\r\\n')"],
        { lineEnd },
      );

      expect(await linesOf(handle.stdout)).toEqual(["a", "b"]);
    },
  );

  it("yields a \\r-ended line of a process while it is still running", async () => {
    const handle = new NodeProcessRunner().spawn(
      process.execPath,
      [
        "-e",
        "process.stdout.write('10%\\r'); process.stderr.write('started\\n'); setTimeout(() => undefined, 30000)",
      ],
      { lineEnd: "carriage-return-too" },
    );
    const iterator = handle.stdout[Symbol.asyncIterator]();
    // why: the 2 s bound below is for the line to arrive, not for the child to start.
    await handle.stderr[Symbol.asyncIterator]().next();
    let timer: NodeJS.Timeout | undefined;
    const noLineYet = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("no line within 2 s"), 2_000);
    });

    try {
      const first = await Promise.race([iterator.next().then((next) => next.value), noLineYet]);
      expect(first).toBe("10%");
    } finally {
      clearTimeout(timer);
      handle.kill("SIGKILL");
      await handle.wait();
    }
  });

  it("captures the same stdout whichever lineEnd is chosen", async () => {
    const runner = new NodeProcessRunner();
    const args = ["-e", writeChunks, "[=  ] 10%\r", "\n[== ] 20%\r\n", "\r[===] 30%\n"];

    const byDefault = await runner.run(process.execPath, args, longDeadline);
    const carriageReturnToo = await runner.run(process.execPath, args, {
      ...longDeadline,
      lineEnd: "carriage-return-too",
    });

    expect(byDefault.stdout).toBe("[=  ] 10%\r\n[== ] 20%\r\n\r[===] 30%\n");
    expect(carriageReturnToo.stdout).toBe(byDefault.stdout);
  });
});

describe("ScriptedProcessRunner: line ends", () => {
  it.each([
    ["newline", ["10%\r20%", "30%"]],
    ["carriage-return-too", ["10%", "20%", "30%"]],
  ] as const)(
    "splits a scripted line at a bare \\r only under carriage-return-too, with lineEnd %s",
    async (lineEnd, expected) => {
      const runner = new ScriptedProcessRunner([
        { match: { args: [], command: "installer" }, stdoutLines: ["10%\r20%", "30%"] },
      ]);
      const handle = runner.spawn("installer", [], { lineEnd });
      const lines: string[] = [];
      for await (const line of handle.stdout) lines.push(line);

      expect(lines).toEqual(expected);
    },
  );

  it.each(["newline", "carriage-return-too"] as const)(
    "reads a \\r ending one chunk and a \\n starting the next as one line end, and keeps an unended last line, with lineEnd %s",
    async (lineEnd) => {
      const runner = new ScriptedProcessRunner([
        {
          chunks: [
            { chunk: "a\r", stream: "stdout" },
            { chunk: "\nb", stream: "stdout" },
          ],
          match: { args: [], command: "installer" },
        },
      ]);
      const handle = runner.spawn("installer", [], { lineEnd });
      const lines: string[] = [];
      for await (const line of handle.stdout) lines.push(line);

      expect(lines).toEqual(["a", "b"]);
      await expect(handle.wait()).resolves.toEqual({ code: 0, stderr: "", stdout: "a\r\nb" });
    },
  );
});
