import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeNpmCli } from "../ports/service/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { type DaemonProbe, runUpdater } from "./index.js";

const PACKAGE_ROOT = "/global/node_modules/simlock";
// why: the updater joins the package root with the host's `join`, so a Windows host has backslashes.
const CLI = join(PACKAGE_ROOT, "dist", "cli", "main.js");
const PID = 4242;
const EPOCH = 1_700_000_000_000;
const WORKER_DIRECTORY = "/home/.simlock";
const GATEWAY_DIRECTORY = "/home/.simlock/gateway";

// why: one log shared by both probes, the installs and the starts, so the order the claim names is read off one list.
// why: a copy into a path that matches `denied` fails as a read-only folder does (EACCES).
class DenyingFilesystem extends MemoryFilesystem {
  constructor(private readonly denied: string | undefined) {
    super();
  }

  override async copyFile(from: string, to: string): Promise<void> {
    if (this.denied !== undefined && to.includes(this.denied)) {
      throw new Error(`EACCES: permission denied, copyfile '${from}' -> '${to}'`);
    }
    await super.copyFile(from, to);
  }
}

class RoleProbe implements DaemonProbe {
  listeningNow = true;
  running: { health: string; version: string } | undefined;

  constructor(
    private readonly role: "worker" | "gateway",
    private readonly log: string[],
    private readonly onStopped: () => void = () => undefined,
    private readonly staysUp = false,
    private readonly down = false,
  ) {
    if (down) this.listeningNow = false;
  }

  async stop(): Promise<void> {
    this.log.push(`stop:${this.role}`);
    if (this.down) throw new Error("ENOENT: no admin.token");
    if (this.staysUp) return;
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

interface StartStep {
  readonly role: "worker" | "gateway";
  /** why: the version the role answers once started, or none when its start fails or it never answers. */
  readonly running?: string;
  readonly code?: number;
}

async function run(
  starts: readonly StartStep[],
  options: {
    readonly workerStaysUp?: true;
    readonly workerDown?: true;
    readonly gatewayTakenOver?: true;
    readonly copyDenied?: string;
  } = {},
) {
  const clock = new FakeClock(EPOCH);
  const filesystem = new DenyingFilesystem(options.copyDenied);
  const log: string[] = [];
  const supervisor = new FakeProcessSupervisor([PID]);
  const probes = {
    worker: new RoleProbe(
      "worker",
      log,
      () => undefined,
      options.workerStaysUp === true,
      options.workerDown === true,
    ),
    gateway: new RoleProbe("gateway", log, () => {
      supervisor.markDead(PID);
      // why: another command started a gateway on the new version once the old one was gone.
      if (options.gatewayTakenOver === true) {
        probes.gateway.listeningNow = true;
        probes.gateway.running = { health: "running", version: "0.4.0" };
      }
    }),
  };
  const directories = { worker: WORKER_DIRECTORY, gateway: GATEWAY_DIRECTORY };
  for (const directory of Object.values(directories)) {
    await filesystem.mkdirp(directory);
    await filesystem.writeFileAtomic(`${directory}/state.db`, "before");
  }
  const npm = new FakeNpmCli({});
  const statesAtStart: string[] = [];
  const lines: string[] = [];
  const processes = new ScriptedProcessRunner(
    starts.map(({ role, running, code = 0 }) => ({
      match: {
        command: process.execPath,
        args:
          role === "worker"
            ? [CLI, "--local", "daemon", "start"]
            : [CLI, "daemon", "start", "--gateway"],
      },
      result: { code, stdout: "", stderr: code === 0 ? "" : "boom" },
      onSpawn: () => {
        log.push(`start:${role}`);
        probes[role].running =
          running === undefined ? undefined : { health: "running", version: running };
        void (async () => {
          statesAtStart.push(await filesystem.readFile(`${directories[role]}/state.db`));
          await filesystem.writeFileAtomic(
            `${directories[role]}/state.db`,
            `migrated by ${running ?? "none"}`,
          );
        })();
      },
    })),
  );
  const exit = await settle(
    runUpdater({
      from: "0.3.0",
      to: "0.4.0",
      role: "gateway",
      pid: PID,
      npm,
      probe: probes.gateway,
      withWorker: { probe: probes.worker, dataDirectory: WORKER_DIRECTORY },
      processes,
      supervisor,
      filesystem,
      clock,
      packageRoot: PACKAGE_ROOT,
      dataDirectory: GATEWAY_DIRECTORY,
      stdout: { write: (chunk) => lines.push(chunk) },
      stderr: { write: () => undefined },
    }),
    clock,
  );
  const files = async (name: string) =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(directories).map(async ([role, directory]) => [
          role,
          (await filesystem.exists(`${directory}/${name}`))
            ? await filesystem.readFile(`${directory}/${name}`)
            : undefined,
        ]),
      ),
    );
  return {
    exit,
    files,
    statesAtStart,
    lines: () => lines.join("").trimEnd().split("\n"),
    log,
    installs: npm.calls.filter((call) => call.method === "install").map((call) => call.spec),
    backups: async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(directories).map(async ([role, directory]) => [
            role,
            await filesystem.exists(`${directory}/update-backup`),
          ]),
        ),
      ),
  };
}

describe("runUpdater with the worker of its install (ADR 0125 §10)", () => {
  it("installs once, stops the worker then the gateway, starts the worker then the gateway, and rolls both back if either does not start", async () => {
    const both = await run([
      { role: "worker", running: "0.4.0" },
      { role: "gateway", running: "0.4.0" },
    ]);

    expect(both.exit, "both start").toBe(0);
    expect(both.installs).toEqual(["simlock@0.4.0"]);
    expect(both.log).toEqual(["stop:worker", "stop:gateway", "start:worker", "start:gateway"]);
    expect(await both.backups()).toEqual({ worker: false, gateway: false });

    const workerFails = await run([
      { role: "worker", code: 1 },
      { role: "worker", running: "0.3.0" },
      { role: "gateway", running: "0.3.0" },
    ]);

    expect(workerFails.exit, "the worker does not start").toBe(1);
    expect(workerFails.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(workerFails.log).toEqual([
      "stop:worker",
      "stop:gateway",
      "start:worker",
      "start:worker",
      "start:gateway",
    ]);
    expect(workerFails.statesAtStart, "databases restored before each rollback start").toEqual([
      "before",
      "before",
      "before",
    ]);
    expect(await workerFails.backups()).toEqual({ worker: false, gateway: false });
    expect(await workerFails.files("update-result.json"), "a result in both folders").toEqual({
      worker: expect.stringContaining("0.4.0 did not start"),
      gateway: expect.stringContaining("0.4.0 did not start"),
    });

    const gatewayFails = await run([
      { role: "worker", running: "0.4.0" },
      { role: "gateway", code: 1 },
      { role: "worker", running: "0.3.0" },
      { role: "gateway", running: "0.3.0" },
    ]);

    expect(gatewayFails.exit, "the gateway does not start").toBe(1);
    expect(gatewayFails.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(gatewayFails.log).toEqual([
      "stop:worker",
      "stop:gateway",
      "start:worker",
      "start:gateway",
      "stop:worker",
      "start:worker",
      "start:gateway",
    ]);
    expect(gatewayFails.statesAtStart, "databases restored before each rollback start").toEqual([
      "before",
      "before",
      "before",
      "before",
    ]);
    expect(await gatewayFails.files("update-result.json")).toEqual({
      worker: expect.stringContaining("0.4.0 did not start"),
      gateway: expect.stringContaining("0.4.0 did not start"),
    });

    const down = await run(
      [
        { role: "worker", running: "0.4.0" },
        { role: "gateway", running: "0.4.0" },
      ],
      { workerDown: true },
    );

    expect(down.exit, "a worker that is not running is started on the new version").toBe(0);
    expect(down.installs).toEqual(["simlock@0.4.0"]);
    expect(down.log).toEqual(["stop:worker", "stop:gateway", "start:worker", "start:gateway"]);

    const takenOver = await run([{ role: "worker", running: "0.4.0" }], { gatewayTakenOver: true });

    expect(takenOver.exit, "a gateway of the new version another command started stays").toBe(0);
    expect(takenOver.log, "only the worker is started").toEqual([
      "stop:worker",
      "stop:gateway",
      "start:worker",
    ]);
    expect(await takenOver.backups()).toEqual({ worker: false, gateway: false });

    const stuck = await run([], { workerStaysUp: true });

    expect(stuck.exit, "the worker does not stop").toBe(1);
    expect(stuck.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(stuck.log, "the gateway never stopped").toEqual(["stop:worker"]);
    expect(stuck.lines()).toEqual([
      '{"stage":"installing"}',
      '{"stage":"restarting"}',
      '{"failed":{"stage":"restarting","message":"the worker did not stop within 10 minutes"}}',
    ]);
  });

  it("starts both roles again on the old version when the worker's databases cannot be copied", async () => {
    const copyFails = await run(
      [
        { role: "worker", running: "0.3.0" },
        { role: "gateway", running: "0.3.0" },
      ],
      { copyDenied: `${WORKER_DIRECTORY}/update-backup` },
    );

    expect(copyFails.exit).toBe(1);
    expect(copyFails.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(copyFails.log).toEqual(["stop:worker", "stop:gateway", "start:worker", "start:gateway"]);
    expect(await copyFails.files("update-result.json")).toMatchObject({
      worker: expect.stringContaining("were not copied"),
      gateway: expect.stringContaining("were not copied"),
    });
  });

  it("starts the gateway again when restoring the worker's databases fails", async () => {
    const restoreFails = await run(
      [
        { role: "worker", code: 1 },
        { role: "gateway", running: "0.3.0" },
      ],
      { copyDenied: `${WORKER_DIRECTORY}/state.db` },
    );

    expect(restoreFails.exit).toBe(1);
    expect(restoreFails.log.at(-1)).toBe("start:gateway");
  });
});
