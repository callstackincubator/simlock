import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { FAKE_LEASE_ENVIRONMENT } from "./fake-driver/fake-driver.js";
import { waitFor, withDaemon } from "./helpers/index.js";
import { REPO_ROOT } from "./helpers/repo-root.js";

const execFileAsync = promisify(execFile);

/**
 * why: The half of containment that faces the lease holder. Everything a Simlock device lives
 * in -- an iOS device set Xcode does not read, an adb server the user's `adb` does not talk
 * to -- is also invisible to the agent that just leased it, so a grant that did not carry
 * the scoping, and wrappers that did not inject it, would hand out an unreachable device.
 */
describe("reaching a leased device", () => {
  /**
   * why: The propagation proof. Nothing here sets `leaseEnvironment`, so the grant carries the fake
   * driver's own defaults -- values chosen to be impossible to produce by accident anywhere
   * downstream. Finding them verbatim in the CLI's JSON means the map made it from the driver,
   * through the core (which forwards it without reading a key), through the contract's output
   * validation at the daemon boundary, over the socket, and out of the CLI's renderer.
   *
   * Asserting `toEqual` rather than `toMatchObject` on purpose: an extra key appearing from
   * somewhere would mean a layer is contributing to a map only drivers are allowed to build.
   */
  it("carries the driver's own environment through every layer, untouched", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] },
    });

    const lease = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--agent-id",
      "env-tracer-agent",
      "--detach",
    ]);
    expect(lease.code).toBe(0);
    const grant = lease.json as { lease: { id: string }; environment: Record<string, string> };
    expect(grant.environment).toEqual(FAKE_LEASE_ENVIRONMENT.ios);

    const exported = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--agent-id",
      "env-tracer-export-agent",
      "--detach",
      "--export-env",
    ]);
    expect(exported.code).toBe(0);
    const evaluated = await execFileAsync("/bin/sh", [
      "-c",
      `${exported.stdout}printf %s "$SIMLOCK_FAKE_AWKWARD"`,
    ]);
    expect(evaluated.stdout).toBe(FAKE_LEASE_ENVIRONMENT.ios["SIMLOCK_FAKE_AWKWARD"]);

    expect((await env.cli(["release", grant.lease.id])).code).toBe(0);
  });

  /**
   * why: Both wrappers, because they are two different drivers answering the same operation and
   * the CLI knows the names but nothing else: which flag scopes the tool, and what its
   * environment has to carry, are the driver's to decide (architecture rule 2).
   *
   * `platform` is the load-bearing half. The daemon *returning* an environment in the
   * resolved command proves nothing on its own -- what the lease holder needs is for it to
   * reach the tool's own process, which only a real spawn can show. `argv` proves the
   * scoping, `platform` proves the injection, and the exit code proves the CLI reports the
   * tool's own result rather than its own.
   */
  it.each([
    ["adb", "android", ["shell", "input", "tap", "100", "200"]],
    ["simctl", "ios", ["list", "devices"]],
  ])(
    "scopes a %s passthrough to its driver's root and injects its environment",
    async (tool, platform, args) => {
      const env = await withDaemon();

      const passthrough = await env.cli([tool, ...args], {
        env: { SIMLOCK_FAKE_PASSTHROUGH_EXIT: "7" },
      });

      // why: The tool's own exit code, not the CLI's: a wrapper that swallowed it would make
      // `simlock adb shell ...` useless in a script.
      expect(passthrough.code).toBe(7);
      expect(JSON.parse(passthrough.stdout)).toEqual({
        argv: [`/fake/${platform}`, ...args],
        // why: the fake reports its working folder; a worker's passthrough keeps the CLI's own,
        // so only that a folder was reported is asserted here.
        cwd: expect.any(String),
        platform,
      });
    },
  );

  // why: the lines are piped and redirected by a shell, which Windows has none of here.
  it.skipIf(process.platform === "win32")(
    "gives a local tool every byte of stdin after the line --token - took, from a pipe and from a file, and refuses a stdin it cannot read with USAGE",
    async () => {
      const env = await withDaemon();
      const minted = await env.cli(["token", "create", "--role", "operator"]);
      expect(minted.code, minted.stderr).toBe(0);
      const { secret } = minted.json as { secret: string };
      const file = join(env.home, "token-and-input");
      await writeFile(file, `${secret}\nfirst\nsecond\n`, { mode: 0o600 });
      const shell = (script: string) =>
        execFileAsync(
          "/bin/sh",
          ["-c", script, process.execPath, join(REPO_ROOT, "dist/cli/main.js"), file, env.home],
          { env: env.env },
        );

      const tool = '"$0" "$1" --token - adb shell --fake-exec-echo-stdin';
      for (const script of [`cat "$2" | ${tool}`, `${tool} < "$2"`]) {
        const { stdout, stderr } = await shell(script);
        expect(JSON.parse(stdout), script).toMatchObject({ stdin: "first\nsecond\n" });
        expect(stderr, script).toBe("");
      }

      await expect(shell('"$0" "$1" whoami --token - < "$3"')).rejects.toMatchObject({
        code: 2,
        stderr: `${JSON.stringify({
          error: {
            code: "USAGE",
            message: "--token - cannot read the token from stdin: it is a directory",
          },
        })}\n`,
      });
    },
  );

  it("forwards SIGINT and SIGTERM to a local passthrough tool and waits for its exit", async () => {
    const env = await withDaemon();
    const preload = join(env.home, "passthrough-signals.cjs");
    await writeFile(
      preload,
      `
        if (process.env.SIMLOCK_FAKE_PASSTHROUGH_PLATFORM) {
          const fs = require('node:fs');
          const finish = process.env.SIMLOCK_TEST_FINISH;
          const watcher = fs.watch(process.env.SIMLOCK_HOME, (_event, name) => {
            if (name !== finish || !fs.existsSync(process.env.SIMLOCK_HOME + '/' + finish)) return;
            watcher.close();
            process.stdout.write('flushed\\n');
            process.exitCode = 23;
          });
          for (const signal of ['SIGINT', 'SIGTERM']) {
            process.on(signal, () => process.stdout.write('received ' + signal + '\\n'));
          }
          process.stdout.write(JSON.stringify({ pid: process.pid }) + '\\n');
        }
      `,
    );

    for (const tool of ["simctl", "adb"]) {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const finish = `finish-${tool}-${signal}`;
        const command = env.cliBackground([tool, "--fake-exec-silent"], {
          env: {
            NODE_OPTIONS: `--require=${preload}`,
            SIMLOCK_TEST_FINISH: finish,
          },
        });
        const { pid: toolPid } = JSON.parse(await command.firstStdoutLine()) as { pid: number };
        const cliPid = command.pid;
        expect(cliPid).toEqual(expect.any(Number));
        try {
          command.kill(signal);
          // why: the broken CLI dies while the tool keeps its inherited pipes open, so close never arrives; parent death ends the probe without a timeout being the failure.
          // why: a CLI that stays alive without forwarding must fail the named assertions below, not this wait, so the wait's timeout is swallowed.
          await waitFor(
            () => command.stdoutSoFar().includes(`received ${signal}\n`) || !processExists(cliPid!),
            { label: "tool received the signal or the CLI exited", timeout: 10_000 },
          ).catch(() => undefined);
          expect
            .soft(command.stdoutSoFar(), `${tool} receives ${signal}`)
            .toContain(`received ${signal}\n`);
          expect.soft(processExists(cliPid!), "CLI waits while the tool is flushing").toBe(true);
          await writeFile(join(env.home, finish), "finish");
          const result = await command.waitForExit();
          expect(result.stdout).toContain("flushed\n");
          expect.soft(result.code, "CLI returns the tool's post-flush exit code").toBe(23);
        } finally {
          if (processExists(toolPid)) process.kill(toolPid, "SIGKILL");
          command.kill("SIGKILL");
          await command.waitForExit();
        }
      }
    }
  });

  // why: One verb is enough: which verbs are refused is each driver's decision, tested with the
  // drivers. What only separate processes show is the refusal reaching the shell as exit 2.
  it("refuses a destructive passthrough with a usage error naming what to run instead", async () => {
    const env = await withDaemon();

    const refusal = await env.cli(["simctl", "delete", "ABCD"]);

    expect(refusal.code).toBe(2);
    expect(refusal.error?.code).toBe("USAGE");
    expect(refusal.error?.message).toContain("simctl delete");
    expect(refusal.error?.message).toContain("simlock release");
    expect(refusal.stdout).toBe("");
  });
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
