import { execFile } from "node:child_process";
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
describe.skipIf(process.platform === "win32")("daemon stop after or during daemon restart", () => {
  it("a daemon stopped after a restart that other commands raced, or while it restarts, stays stopped with no updater left, on a worker and on a gateway", async () => {
    for (const role of ["worker", "gateway"] as const) {
      const env = await startedEnv(role);
      expect(await processesOf(env), `${role}: before the restart`).toEqual(["daemon"]);

      const restarted = await env.cli(["daemon", "restart"]);
      expect(restarted.code, restarted.stderr).toBe(0);
      // why: each command starts a daemon when it finds none, so one after another they cover the gap.
      for (let call = 0; call < 4; call += 1) await env.cli(["status"]);
      const stopped = await env.cli(["daemon", "stop"]);
      expect(stopped.code, stopped.stderr).toBe(0);
      expect(await processesOf(env), `${role}: after the raced restart`).toEqual([]);

      expect((await env.cli(["daemon", "start"])).code).toBe(0);
      expect((await env.cli(["daemon", "restart"])).code).toBe(0);
      const during = await env.cli(["daemon", "stop"]);
      expect(during.code, during.stderr).toBe(0);
      expect(await processesOf(env), `${role}: stopped while it restarted`).toEqual([]);
    }
  }, 60_000);
});
