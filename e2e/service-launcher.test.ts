import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import {
  pidsHoldingSocket,
  REPO_ROOT,
  runningAfterRestart,
  setGatewayPort,
  startOnFreePort,
  type TestEnv,
  waitFor,
  withDaemon,
} from "./helpers/index.js";

const MAIN = join(REPO_ROOT, "dist/daemon/main.js");
const APP = join(REPO_ROOT, "dist/bin/Simlock.app");
const PROGRAM = "Simlock.app/Contents/MacOS/simlock-daemon";

interface Started {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
}

function follow(child: ChildProcess): Started {
  onTestFinished(() => void child.kill("SIGKILL"));
  return {
    child,
    exited: new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    }),
  };
}

const messages = async (env: TestEnv): Promise<readonly string[]> =>
  (await readFile(env.logPath, "utf8"))
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => (JSON.parse(line) as { message: string }).message);

async function serves(env: TestEnv, pid?: number): Promise<void> {
  await waitFor(
    async () => {
      const { json } = await env.cli(["daemon", "status", "--json"]);
      return (json as { daemon?: { health?: string } }).daemon?.health === "running";
    },
    { label: "the daemon runs" },
  );
  if (pid !== undefined) expect(await pidsHoldingSocket(env.socketPath)).toEqual([pid]);
}

async function detachedLease(env: TestEnv): Promise<void> {
  const lease = await env.cli(["lease", "--platform", "ios", "--device", "iPhone 16", "--detach"]);
  expect(lease.code, lease.stderr).toBe(0);
  const { device } = lease.json as { device: { driverDeviceId: string } };
  await runningAfterRestart(env, device.driverDeviceId);
}

async function leaseCount(env: TestEnv): Promise<number> {
  return ((await env.cli(["list", "--leases"])).json as unknown[]).length;
}

const driverScript = {
  ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] },
};

// why: the daemon's half of the contract with `simlock-daemon`, with this test as the launcher, so it runs where no launcher can be built.
describe.skipIf(process.platform === "win32")("a daemon started by a service launcher", () => {
  function launch(env: TestEnv): Started {
    return follow(
      spawn(process.execPath, [MAIN], {
        env: { ...env.env, SIMLOCK_LAUNCHER_FD: "3" },
        stdio: ["ignore", "ignore", "ignore", "pipe"],
      }),
    );
  }

  it("stops once and cleanly when its launcher is gone, also when SIGTERM comes again during that stop, and the next daemon has the lease", async () => {
    const env = await withDaemon({
      mode: "auto",
      driverScript,
      configOverrides: {
        warmPool: {
          enabled: true,
          targets: [{ count: 1, model: "iPhone 16", osVersion: "18.4", platform: "ios" }],
        },
      },
    });
    const { child, exited } = launch(env);
    await serves(env, child.pid);
    await detachedLease(env);
    await waitFor(
      async () =>
        ((await env.cli(["list", "--devices"])).json as { state: string }[]).some(
          (device) => device.state === "ready",
        ),
      { label: "an idle device, which the stop has to shut down" },
    );
    await env.driverScript.merge({ ios: { latencyMs: { shutdown: 1_000 } } });

    child.stdio[3]?.destroy();
    await waitFor(async () => (await messages(env)).includes("Daemon stopping"), {
      label: "the daemon saw the pipe end",
    });
    // why: again and again, because the kernel makes one of two signals sent at once.
    const signals = setInterval(() => child.kill("SIGTERM"), 50);
    onTestFinished(() => clearInterval(signals));

    expect(await exited).toBe(0);
    clearInterval(signals);
    const logged = await messages(env);
    expect(logged.filter((message) => message === "Daemon stopping")).toHaveLength(1);
    expect(logged).toContain("Daemon stopped");
    expect(existsSync(env.socketPath)).toBe(false);

    await env.startDaemon();
    expect(await leaseCount(env)).toBe(1);
  }, 60_000);

  it("exits after daemon stop while its launcher still holds the pipe", async () => {
    const env = await withDaemon({ mode: "auto", driverScript });
    const { child, exited } = launch(env);
    await serves(env, child.pid);

    expect((await env.cli(["daemon", "stop"])).code).toBe(0);

    expect(await exited).toBe(0);
  }, 60_000);
});

// why: launchd is the one part this cannot have, so the test starts `simlock-daemon` again as launchd would.
describe.skipIf(process.platform !== "darwin" || !existsSync(APP))(
  "the real daemon under the built simlock-daemon",
  () => {
    // why: each role is another daemon with a data directory of its own, so no row can use the other's.
    it.each(["worker", "gateway"] as const)(
      "a %s runs as the child of simlock-daemon; a killed launcher leaves one daemon with the leases kept, and daemon stop ends the launcher with 0",
      async (role) => {
        const env = await withDaemon({
          mode: "auto",
          ...(role === "gateway" ? { role } : { driverScript }),
        });
        const folder = join(env.dataDirectory, "service");
        mkdirSync(folder, { mode: 0o700, recursive: true });
        cpSync(APP, join(folder, "Simlock.app"), { recursive: true });
        const environment = Object.fromEntries(
          Object.entries(env.env).filter(([name]) => name.startsWith("SIMLOCK_")),
        );
        writeFileSync(
          join(folder, "service.json"),
          JSON.stringify({
            node: process.execPath,
            main: MAIN,
            args: role === "gateway" ? ["--gateway"] : [],
            environment,
            stopLimitMs: 60_000,
          }),
          { mode: 0o600 },
        );
        const launch = () => follow(spawn(join(folder, PROGRAM), [], { stdio: "ignore" }));
        const childrenOf = (pid: number | undefined) =>
          spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
            .stdout.split("\n")
            .filter(Boolean)
            .map(Number);
        const nodeOf = async ({ child }: Started): Promise<number> => {
          await waitFor(() => childrenOf(child.pid).length === 1, { label: "Node under it" });
          return childrenOf(child.pid)[0] ?? 0;
        };
        const isAlive = (pid: number) => spawnSync("ps", ["-p", String(pid)]).status === 0;

        const { started: first } = await startOnFreePort(async (port) => {
          if (role === "gateway") await setGatewayPort(env, port);
          const launcher = launch();
          const ended = await Promise.race([launcher.exited, serves(env)]);
          if (ended !== undefined) {
            throw Object.assign(new Error("the gateway lost its port"), { code: "EADDRINUSE" });
          }
          return launcher;
        });
        const firstNode = await nodeOf(first);
        await serves(env, firstNode);
        if (role === "worker") await detachedLease(env);

        first.child.kill("SIGKILL");
        await first.exited;
        const second = launch();
        const secondNode = await nodeOf(second);
        expect(isAlive(firstNode)).toBe(false);
        await serves(env, secondNode);
        if (role === "worker") expect(await leaseCount(env)).toBe(1);

        expect((await env.cli(["daemon", "stop"])).code).toBe(0);
        expect(await second.exited).toBe(0);
        expect(isAlive(secondNode)).toBe(false);
      },
      60_000,
    );
  },
);
