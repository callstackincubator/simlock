import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  freeLoopbackPort,
  REPO_ROOT,
  startOnFreePort,
  setGatewayPort,
  type TestEnv,
  waitFor,
  withDaemon,
} from "./helpers/index.js";

// why: an env's teardown stops only the worker's socket, so a test stops a gateway it started in its own `finally`.

const NO_GATEWAY = "No gateway on this machine. Start one with: simlock --gateway daemon start";
const MODE_REMOVED =
  '"mode" is no longer a config key. A daemon started with --gateway is a gateway; any other is a worker. Remove "mode" from config.json.';

function gatewayFolder(env: TestEnv): string {
  return join(env.home, "gateway");
}

async function makeGatewayPresent(env: TestEnv): Promise<void> {
  const port = await freeLoopbackPort();
  const set = await setGatewayPort(env, port);
  expect(set.code, set.stderr).toBe(0);
}

async function gatewayLog(env: TestEnv): Promise<string> {
  return readFile(join(gatewayFolder(env), "daemon.log"), "utf8").catch(() => "");
}

// why: `freeLoopbackPort` releases its port, so another process can take it before the gateway
// binds it. The step that starts the gateway runs on a port set just before it; a gateway that
// logs EADDRINUSE during the step has lost the port, and the step runs again on a new one.
async function startingGateway<T>(env: TestEnv, step: () => Promise<T>): Promise<T> {
  const { started } = await startOnFreePort(async (port) => {
    const before = (await gatewayLog(env)).length;
    const set = await setGatewayPort(env, port);
    expect(set.code, set.stderr).toBe(0);
    const result = await step();
    if ((await gatewayLog(env)).slice(before).includes("EADDRINUSE")) {
      throw Object.assign(new Error(`the gateway lost port ${String(port)}`), {
        code: "EADDRINUSE",
      });
    }
    return result;
  });
  return started;
}

async function startGateway(env: TestEnv): Promise<void> {
  const started = await startingGateway(env, () => env.cli(["--gateway", "daemon", "start"]));
  expect(started.code, started.stderr).toBe(0);
  await waitFor(() => existsSync(join(gatewayFolder(env), "admin.token")), {
    label: "the gateway's admin.token written",
  });
}

async function stopGateway(env: TestEnv): Promise<void> {
  await env.cli(["--gateway", "daemon", "stop"]);
}

function daemonMode(result: { readonly json: unknown }): unknown {
  return (result.json as { daemon: { mode: string } }).daemon.mode;
}

describe("daemon folders (ADR 0034)", () => {
  it("with no gateway present, every --gateway command but daemon start and config set exits 2 with GATEWAY_NOT_PRESENT and starts nothing, and --help prints usage", async () => {
    const env = await withDaemon({ mode: "auto" });

    for (const argv of [
      ["status"],
      ["daemon", "status"],
      ["daemon", "stop"],
      ["daemon", "logs"],
      ["events", "--since", "1h"],
      ["config", "get"],
      ["adb", "shell", "ls", "-h"],
      ["adb", "-h"],
      ["simctl", "--help"],
    ]) {
      const result = await env.cli(["--gateway", ...argv]);

      expect({ argv, code: result.code, error: result.error }).toEqual({
        argv,
        code: 2,
        error: { code: "GATEWAY_NOT_PRESENT", message: NO_GATEWAY },
      });
    }
    expect(existsSync(gatewayFolder(env))).toBe(false);
    expect(existsSync(env.socketPath)).toBe(false);

    for (const argv of [["status", "--help"], ["--help"]]) {
      const usage = await env.cli(["--gateway", ...argv]);

      expect({ argv, code: usage.code, error: usage.error }).toEqual({ argv, code: 0 });
      expect(usage.stdout).toContain("Usage: simlock");
    }
  });

  it("--gateway config set makes a gateway present in an owner-only folder, after which --gateway status starts it", async () => {
    const env = await withDaemon({ mode: "auto" });

    try {
      await makeGatewayPresent(env);
      expect(existsSync(join(gatewayFolder(env), "config.json"))).toBe(true);
      expect((await stat(gatewayFolder(env))).mode & 0o777).toBe(0o700);

      const status = await startingGateway(env, () => env.cli(["--gateway", "status", "--json"]));

      expect(status.code, status.stderr).toBe(0);
      expect(daemonMode(status)).toBe("gateway");
    } finally {
      await stopGateway(env);
    }
  });

  it("a gateway started with --gateway runs beside the worker of the same root, each in its own folder", async () => {
    const env = await withDaemon();

    try {
      await startGateway(env);

      const worker = await env.cli(["status", "--json"]);
      const gateway = await env.cli(["--gateway", "status", "--json"]);

      expect(daemonMode(worker)).toBe("worker");
      expect(daemonMode(gateway)).toBe("gateway");
      const workerInstance = await readFile(join(env.home, "instance.json"), "utf8");
      const gatewayInstance = await readFile(join(gatewayFolder(env), "instance.json"), "utf8");
      expect(gatewayInstance).not.toBe(workerInstance);
      const gatewayState = new DatabaseSync(join(gatewayFolder(env), "state.db"));
      try {
        const devicesTables = gatewayState
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'devices'")
          .all();
        expect(devicesTables).toEqual([]);
      } finally {
        gatewayState.close();
      }
    } finally {
      await stopGateway(env);
    }
  });

  it("a daemon started from a config that still sets mode does not start, and the CLI prints the mode message with exit 2", async () => {
    const env = await withDaemon({ mode: "auto" });
    await writeFile(env.configPath, '{"mode":"worker"}\n', "utf8");

    const result = await env.cli(["daemon", "start"]);

    expect(result.code).toBe(2);
    expect(result.error).toEqual({ code: "USAGE", message: MODE_REMOVED });
    expect(existsSync(env.socketPath)).toBe(false);
  });

  it("the daemon entry run in a folder that still holds state.json exits 1, logs the upgrade instructions as its last line and creates no state.db", async () => {
    const env = await withDaemon({ mode: "auto" });
    await writeFile(join(env.home, "state.json"), "{}\n", "utf8");

    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [join(REPO_ROOT, "dist/daemon/main.js")], {
        env: env.env,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("close", resolve);
    });

    expect(code).toBe(1);
    const lines = (await readFile(join(env.home, "daemon.log"), "utf8")).trim().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({
      fields: {
        message: `Found ${join(env.home, "state.json")}, which this Simlock no longer reads. To upgrade: with the older Simlock, release every lease and run \`simlock nuke --delete-devices\`; then remove ${join(env.home, "state.json")} and start again. See https://incubator.callstack.com/simlock/docs/worker/daemon#from-a-version-that-used-statejson.`,
      },
      message: "Daemon failed to start",
    });
    expect(existsSync(join(env.home, "state.db"))).toBe(false);
  });

  it("on a machine with only a present gateway, plain daemon start and plain status reach the gateway and start no worker", async () => {
    const env = await withDaemon({ mode: "auto" });

    try {
      const started = await startingGateway(env, () => env.cli(["daemon", "start"]));
      const status = await env.cli(["status", "--json"]);

      expect(started.code, started.stderr).toBe(0);
      expect(status.code, status.stderr).toBe(0);
      expect(daemonMode(status)).toBe("gateway");
      expect(existsSync(join(env.home, "instance.json"))).toBe(false);
    } finally {
      await stopGateway(env);
    }
  });

  it("with a worker and a present gateway, a plain worker drain exits 2 with the worker's message and the --gateway hint; with --gateway the gateway answers UNKNOWN_WORKER (exit 12) for the worker's id", async () => {
    const env = await withDaemon();

    try {
      await startGateway(env);
      const workerId = JSON.parse(await readFile(join(env.home, "instance.json"), "utf8")).id;

      const plain = await env.cli(["worker", "drain", workerId]);
      const viaGateway = await env.cli(["--gateway", "worker", "drain", workerId]);

      expect(plain.code).toBe(2);
      expect(plain.error).toEqual({
        code: "UNSUPPORTED_IN_WORKER_MODE",
        message:
          "worker.drain acts on a gateway's workers, and this daemon is not a gateway. A gateway also runs on this machine: run the command again with --gateway.",
      });
      expect(viaGateway.code).toBe(12);
      expect(viaGateway.error?.code).toBe("UNKNOWN_WORKER");
    } finally {
      await stopGateway(env);
    }
  });

  describe("MCP", () => {
    it("simlock --gateway mcp lists the gateway's catalog, plain simlock mcp lists the worker's", async () => {
      const env = await withDaemon();
      await env.driverScript.set({
        ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] },
      });

      try {
        await startGateway(env);
        const workerMcp = await env.mcpClient();
        const gatewayMcp = await env.mcpClient({ gateway: true });

        const workerCatalog = await workerMcp.client.callTool({
          name: "list_devices",
          arguments: {},
        });
        const gatewayCatalog = await gatewayMcp.client.callTool({
          name: "list_devices",
          arguments: {},
        });

        expect(workerCatalog.structuredContent).toMatchObject({
          platforms: expect.arrayContaining([
            expect.objectContaining({ platform: "ios", models: ["iPhone 16"] }),
          ]),
        });
        expect(gatewayCatalog.structuredContent).toEqual({
          platforms: [],
          physicalDevices: [],
        });
      } finally {
        await stopGateway(env);
      }
    });

    it("with no gateway present, a --gateway mcp tool call fails with GATEWAY_NOT_PRESENT", async () => {
      const env = await withDaemon({ mode: "auto" });
      const mcp = await env.mcpClient({ gateway: true });

      const result = await mcp.client.callTool({ name: "list_devices", arguments: {} });

      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}")).toEqual({
        code: "GATEWAY_NOT_PRESENT",
        message: NO_GATEWAY,
      });
      expect(existsSync(gatewayFolder(env))).toBe(false);
    });
  });
});
