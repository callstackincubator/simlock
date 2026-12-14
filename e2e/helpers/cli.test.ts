import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { withDaemon } from "./env.js";

describe("cli timeout", () => {
  it("rejects with what the command had printed to stdout and to stderr when it passes its timeout", async () => {
    const env = await withDaemon({ mode: "auto" });
    const dir = mkdtempSync(join(tmpdir(), "cli-timeout-"));
    const printed = join(dir, "printed");
    const entry = join(dir, "hangs.cjs");
    // why: it exits on its own after 30 s, so a test that fails early leaves nothing running.
    writeFileSync(
      entry,
      `const fs = require("node:fs");
      fs.writeSync(1, "Installing 0.0.1-b\\nRestarting the daemon\\n");
      fs.writeSync(2, "npm warn old lockfile\\n");
      fs.writeFileSync(${JSON.stringify(printed)}, "");
      setTimeout(() => {}, 30_000);`,
    );
    // why: the command is real and only its timeout is on a fake clock, so a loaded host that
    // starts it late cannot make the timeout come before the output.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = env.cli(["update"], { entry, timeout: 60_000 }).then(
        (result) => `exited with code ${result.code}`,
        (error: Error) => error.message,
      );
      const nextLoopTurn = () => new Promise((resolve) => setImmediate(resolve));
      while (!existsSync(printed)) await nextLoopTurn();
      // why: both writes are in the pipes by now. A turn that starts in the middle of an event-loop
      // iteration can end before that iteration's poll phase reads them, and the turn after it
      // always begins with a poll phase, so two turns read both pipes however late this ran.
      await nextLoopTurn();
      await nextLoopTurn();
      vi.advanceTimersByTime(60_000);

      expect(await outcome).toBe(
        "simlock update timed out after 60000ms; " +
          "stdout: Installing 0.0.1-b\nRestarting the daemon; stderr: npm warn old lockfile",
      );
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cliBackground firstStdoutLine", () => {
  it("rejects with the exit code and stderr, not the timeout, when the process exits without a stdout line", async () => {
    const env = await withDaemon();

    await expect(env.cliBackground(["lease", "--bogus"]).firstStdoutLine(60_000)).rejects.toThrow(
      /^simlock lease --bogus exited with code 2, signal null before printing a stdout line; stderr: .*Unknown option '--bogus'/,
    );
  });

  it("rejects a call made after the process has already exited without a stdout line", async () => {
    const env = await withDaemon();
    const handle = env.cliBackground(["lease", "--bogus"]);
    await handle.waitForExit();

    await expect(handle.firstStdoutLine(60_000)).rejects.toThrow(/exited with code 2/);
  });

  it("resolves the line a process printed just before exiting, for a call made before or after the exit", async () => {
    const env = await withDaemon();
    const handle = env.cliBackground(["--help"]);
    const beforeExit = handle.firstStdoutLine(60_000);

    expect((await handle.waitForExit()).code).toBe(0);
    await expect(beforeExit).resolves.toBe("Usage: simlock <command> [options]");
    await expect(handle.firstStdoutLine(60_000)).resolves.toBe(
      "Usage: simlock <command> [options]",
    );
  });

  it("resolves a line printed after the process exited, once the pipe closes", async () => {
    const env = await withDaemon();
    const dir = mkdtempSync(join(tmpdir(), "late-stdout-"));
    const preload = join(dir, "late-stdout.cjs");
    writeFileSync(
      preload,
      `process.on("exit", () => {
        require("node:child_process")
          .spawn("sh", ["-c", "sleep 1; echo late line"], { detached: true, stdio: "inherit" })
          .unref();
      });`,
    );
    try {
      const handle = env.cliBackground(["lease", "--bogus"], {
        env: { NODE_OPTIONS: `--require ${preload}` },
      });

      await expect(handle.firstStdoutLine(60_000)).resolves.toBe("late line");
      expect((await handle.waitForExit()).code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cliBackground timeouts", () => {
  it("name the command and what it had printed to stdout and to stderr, waiting for a first line or for the exit", async () => {
    const env = await withDaemon();
    const dir = mkdtempSync(join(tmpdir(), "background-timeout-"));
    const entry = join(dir, "hangs.cjs");
    // why: stdout ends without a newline, so no first line ever arrives. It exits on its own after
    // 60 s, so a test run that is killed leaves nothing running.
    writeFileSync(
      entry,
      `process.stdout.write("Booting iPhone 17");
      process.stderr.write("first warning\\nsecond warning\\n");
      setTimeout(() => {}, 60_000);`,
    );
    try {
      const handle = env.cliBackground(["lease", "--platform", "ios"], { entry });
      await expect.poll(() => handle.stdoutSoFar(), { timeout: 30_000 }).toBe("Booting iPhone 17");
      await expect
        .poll(() => handle.stderrSoFar(), { timeout: 30_000 })
        .toBe("first warning\nsecond warning\n");

      const messageOf = (wait: Promise<unknown>) =>
        wait.then(
          () => "did not time out",
          (error: Error) => error.message,
        );
      expect({
        firstStdoutLine: await messageOf(handle.firstStdoutLine(1)),
        waitForExit: await messageOf(handle.waitForExit(1)),
      }).toEqual({
        firstStdoutLine:
          "simlock lease --platform ios timed out after 1ms waiting for first stdout line; " +
          "stdout: Booting iPhone 17; stderr: first warning\nsecond warning",
        waitForExit:
          "simlock lease --platform ios timed out after 1ms waiting for exit; " +
          "stdout: Booting iPhone 17; stderr: first warning\nsecond warning",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
