import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { startOnFreePort, type TestEnv, waitFor, withDaemon } from "./helpers/index.js";

const execFileAsync = promisify(execFile);

/** why: a daemon and an updater carry their home only in their environment, which `e` makes `ps` print. */
async function processesOf(env: TestEnv): Promise<string[]> {
  const { stdout } = await execFileAsync("ps", ["axeww", "-o", "pid=,command="], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split("\n").flatMap((line) => {
    const entry = /dist\/(daemon|updater)\/main\.js/.exec(line)?.[1];
    return entry !== undefined && `${line} `.includes(`SIMLOCK_HOME=${env.home} `) ? [entry] : [];
  });
}

async function startedEnv(role: "worker" | "gateway"): Promise<TestEnv> {
  if (role === "worker") return withDaemon();
  const { started } = await startOnFreePort((port) =>
    withDaemon({
      role: "gateway",
      configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
    }),
  );
  return started;
}

async function waitForReadyDevice(env: TestEnv, model: string): Promise<void> {
  await waitFor(
    async () => {
      const rows = (await env.cli(["list", "--devices"])).json as {
        spec: { model: string };
        state: string;
      }[];
      return rows.some((row) => row.state === "ready" && row.spec.model === model);
    },
    { label: `the warm pool makes a ready ${model}` },
  );
}

describe("daemon stop then start", () => {
  // why: #1295. A stop that still has an idle device to shut down holds its socket for that time;
  // the 2 s shutdown latency stands in for a real simulator's shutdown.
  it("daemon start right after daemon stop returns, while the old daemon is still stopping, starts a new daemon and status says running", async () => {
    const env = await withDaemon({
      configOverrides: {
        warmPool: {
          enabled: true,
          targets: [{ count: 1, model: "iPhone 16", osVersion: "18.4", platform: "ios" }],
        },
      },
      driverScript: { ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] } },
    });
    await waitForReadyDevice(env, "iPhone 16");
    await env.driverScript.merge({ ios: { latencyMs: { shutdown: 2_000 } } });

    const stop = await env.cli(["daemon", "stop"]);
    expect(stop.code, stop.stderr).toBe(0);
    const start = await env.cli(["daemon", "start", "--json"]);

    expect({ code: start.code, stderr: start.stderr, json: start.json }).toEqual({
      code: 0,
      stderr: "",
      json: { status: "running" },
    });
    const status = await env.cli(["daemon", "status", "--json"]);
    expect(status.json).toMatchObject({ daemon: { health: "running", mode: "worker" } });
  }, 60_000);
});

// why: the processes of one home are told apart by their environment, which Windows does not show.
describe.skipIf(process.platform === "win32")("daemon stop after daemon restart", () => {
  it("daemon restart raced by other commands returns with one daemon running and its updater done, so a daemon stop right after it leaves neither, on a worker and on a gateway", async () => {
    for (const role of ["worker", "gateway"] as const) {
      const env = await startedEnv(role);
      expect(await processesOf(env), `${role}: before the restart`).toEqual(["daemon"]);

      const restart = env.cli(["daemon", "restart"]);
      // why: each command starts a daemon when it finds none, so one after another they cover the gap.
      const racing = (async () => {
        for (let call = 0; call < 4; call += 1) await env.cli(["status"]);
      })();
      const restarted = await restart;
      expect(restarted, role).toMatchObject({ code: 0 });
      expect(restarted.stdout, role).toMatch(/^Daemon restarting\nDaemon running\n/);
      await racing;

      const stopped = await env.cli(["daemon", "stop"]);
      expect(stopped.code, stopped.stderr).toBe(0);
      await waitFor(async () => (await processesOf(env)).length === 0, {
        timeout: 10_000,
        label: `the ${role}'s daemon exits and none comes back`,
      });
    }
  }, 60_000);

  it("daemon restart whose new daemon cannot start exits 1 with the reason", async () => {
    const env = await startedEnv("worker");
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = taken.address() as AddressInfo;
      const config = JSON.parse(await readFile(env.configPath, "utf8")) as object;
      await writeFile(
        env.configPath,
        JSON.stringify({ ...config, http: { enabled: true, host: "127.0.0.1", port } }),
      );
      const restarted = await env.cli(["daemon", "restart"]);
      expect(restarted.code).toBe(1);
      expect(restarted.stderr).toMatch(
        /"code":"DAEMON_STARTUP_FAILED","message":"The daemon did not restart: daemon start: .*EADDRINUSE/,
      );
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  }, 60_000);
});
