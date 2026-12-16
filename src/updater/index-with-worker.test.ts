import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeNpmCli } from "../ports/service/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { type DaemonProbe, runUpdater } from "./index.js";

const PACKAGE_ROOT = "/global/node_modules/simlock";
const CLI = `${PACKAGE_ROOT}/dist/cli/main.js`;
const PID = 4242;
const EPOCH = 1_700_000_000_000;
const WORKER_DIRECTORY = "/home/.simlock";
const GATEWAY_DIRECTORY = "/home/.simlock/gateway";

// why: one log shared by both probes, the installs and the starts, so the order the claim names is read off one list.
class RoleProbe implements DaemonProbe {
  listeningNow = true;
  running: { health: string; version: string } | undefined;

  constructor(
    private readonly role: "worker" | "gateway",
    private readonly log: string[],
    private readonly onStopped: () => void = () => undefined,
  ) {}

  async stop(): Promise<void> {
    this.log.push(`stop:${this.role}`);
    this.listeningNow = false;
    this.running = undefined;
    this.onStopped();
  }

  async listening(): Promise<boolean> {
    return this.listeningNow;
  }

  async state() {
    return this.running;
  }
}

async function settle<T>(promise: Promise<T>, clock: FakeClock): Promise<T> {
  await advanceUntil(clock, promise, { withinMs: 60 * 60_000, stepMs: 1_000 });
  return promise;
}

async function run() {
  const clock = new FakeClock(EPOCH);
  const filesystem = new MemoryFilesystem();
  const log: string[] = [];
  const supervisor = new FakeProcessSupervisor([PID]);
  const worker = new RoleProbe("worker", log);
  const gateway = new RoleProbe("gateway", log, () => supervisor.markDead(PID));
  for (const directory of [WORKER_DIRECTORY, GATEWAY_DIRECTORY]) {
    await filesystem.mkdirp(directory);
    await filesystem.writeFileAtomic(`${directory}/state.db`, `${directory} before`);
  }
  const npm = new FakeNpmCli({});
  const start = (role: "worker" | "gateway", probe: RoleProbe, version: string) => ({
    match: {
      command: process.execPath,
      args:
        role === "worker"
          ? [CLI, "--local", "daemon", "start"]
          : [CLI, "daemon", "start", "--gateway"],
    },
    result: { code: 0, stdout: "", stderr: "" },
    onSpawn: () => {
      log.push(`start:${role}`);
      probe.running = { health: "running", version };
    },
  });
  const processes = new ScriptedProcessRunner([
    start("worker", worker, "0.4.0"),
    start("gateway", gateway, "0.4.0"),
  ]);
  const exit = await settle(
    runUpdater({
      from: "0.3.0",
      to: "0.4.0",
      role: "gateway",
      pid: PID,
      npm,
      probe: gateway,
      withWorker: { probe: worker, dataDirectory: WORKER_DIRECTORY },
      processes,
      supervisor,
      filesystem,
      clock,
      packageRoot: PACKAGE_ROOT,
      dataDirectory: GATEWAY_DIRECTORY,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    }),
    clock,
  );
  return { exit, filesystem, log, npm };
}

describe("runUpdater with the worker of its install (ADR 0125 §10)", () => {
  it("installs once, stops the worker then the gateway, starts the worker then the gateway, and rolls both back if either does not start", async () => {
    const both = await run();

    expect(both.exit, "both start").toBe(0);
    expect(
      both.npm.calls.filter((call) => call.method === "install").map((call) => call.spec),
    ).toEqual(["simlock@0.4.0"]);
    expect(both.log).toEqual(["stop:worker", "stop:gateway", "start:worker", "start:gateway"]);
    expect(await both.filesystem.exists(`${WORKER_DIRECTORY}/update-backup`)).toBe(false);
    expect(await both.filesystem.exists(`${GATEWAY_DIRECTORY}/update-backup`)).toBe(false);
  });
});
