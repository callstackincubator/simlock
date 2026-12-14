import { describe, expect, it } from "vitest";
import { fakeWorkerContext } from "../modules/testing.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import type { AgentDeviceModuleConfig } from "./definition.js";
import { FakeAgentDeviceHealth } from "./testing.js";
import { createWorkerWith } from "./worker.js";

const packageRoot = "/opt/ad/node_modules/agent-device";
const realCli = `${packageRoot}/bin/agent-device.mjs`;
const entry = `${packageRoot}/dist/src/internal/daemon.js`;
const command = "/opt/ad/bin/agent-device";
const dataDirectory = "/data/simlock";
const nodePath = "/usr/bin/node";

async function startWorker(config: Partial<AgentDeviceModuleConfig>) {
  const { ctx, clock } = await fakeWorkerContext<AgentDeviceModuleConfig>("agent-device", {
    command,
    enabled: true,
    ...config,
  } as AgentDeviceModuleConfig);
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(dataDirectory);
  await filesystem.mkdirp("/opt/ad/bin");
  await filesystem.mkdirp(`${packageRoot}/bin`);
  await filesystem.mkdirp(`${packageRoot}/dist/src/internal`);
  await filesystem.writeFileAtomic(realCli, "#!/usr/bin/env node\n");
  filesystem.defineAttributes(realCli, { mode: 0o755 });
  await filesystem.writeFileAtomic(`${packageRoot}/package.json`, '{"name":"agent-device"}');
  await filesystem.writeFileAtomic(entry, "");
  filesystem.defineSymlink(command, realCli);
  const processSupervisor = new FakeProcessSupervisor();
  const tcpProbe = new FakeTcpProbe();
  const version = {
    match: { args: [realCli, "--version"], command: nodePath },
    result: { code: 0, stderr: "", stdout: "0.21.40\n" },
  };
  const daemon = (pid: number, port: number, stateName: string, marker: readonly string[]) => ({
    hangs: true,
    match: { args: [entry, `--simlock-home=${dataDirectory}`, ...marker], command: nodePath },
    onSpawn: async () => {
      processSupervisor.markAlive(pid);
      await filesystem.writeFileAtomic(
        `${dataDirectory}/${stateName}/daemon.json`,
        JSON.stringify({ httpPort: port, pid, token: "t", version: "0.21.40" }),
      );
      tcpProbe.startListening(port);
    },
  });
  const processRunner = new ScriptedProcessRunner([
    version,
    daemon(2, 4310, "agent-device", []),
    version,
    daemon(4, 4311, "agent-device-phones", ["--simlock-role=phones"]),
  ]);
  const health = new FakeAgentDeviceHealth();
  health.respondWith({ rpcProtocolVersion: 3, service: "agent-device-daemon" });
  const runnerPrebuild = { run: () => Promise.resolve(), stop: () => Promise.resolve() };
  const worker = createWorkerWith({ health, runnerPrebuild })({
    ...ctx,
    dataDirectory,
    environment: {},
    filesystem,
    hostPlatform: "darwin",
    nodePath,
    nodeVersion: "22.14.0",
    processRunner,
    processSupervisor,
    tcpProbe,
  });
  void worker.hooks?.afterSocketClaimed?.();
  await advanceUntil(clock, () => processRunner.calls.length >= 2, {
    stepMs: 100,
    withinMs: 60_000,
  });
  return processRunner;
}

// why: `createWorkerWith` is the seam the spec names (B4), and the module's index exports only the production worker, with no way to hand it a stub build.
describe("the agent-device worker's runner idle stop", () => {
  it("hands capabilities.agent-device.iosRunnerIdleStopMs from config to the simulator daemon's environment", async () => {
    const set = await startWorker({ iosRunnerIdleStopMs: 600_000 });
    const unset = await startWorker({});

    expect(set.calls[1]?.options.env?.["AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS"]).toBe("600000");
    expect(unset.calls[1]?.options.env).not.toHaveProperty("AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS");
  });
});
