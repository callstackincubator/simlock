import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeNpmCli, type NpmInstallOptions, type NpmOutcome } from "../ports/service/index.js";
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
const LOCK = `${WORKER_DIRECTORY}/updater.json`;
const UPDATER_PID = 777;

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
    private readonly stopsAfter: Promise<void> | undefined = undefined,
  ) {
    if (down) this.listeningNow = false;
  }

  async stop(): Promise<void> {
    this.log.push(`stop:${this.role}`);
    if (this.down) throw new Error("ENOENT: no admin.token");
    if (this.stopsAfter !== undefined) {
      void this.stopsAfter.then(() => (this.listeningNow = false));
      return;
    }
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
  /** why: the CLI process itself cannot be started. */
  readonly spawnFails?: true;
}

async function run(
  starts: readonly StartStep[],
  options: {
    readonly workerStaysUp?: true;
    readonly workerDown?: true;
    /** why: a command of the user replaced the gateway by one of the new version while the worker's stop was waited for. */
    readonly gatewayReplacedEarly?: true;
    readonly workerReplaced?: "before the reinstall" | "during the reinstall";
    readonly gatewayTakenOver?: true;
    readonly copyDenied?: string;
    readonly installs?: readonly NpmOutcome[];
    /** why: the hash the gateway's check found signed, and what npm says of the download each time it is asked. */
    readonly signed?: { readonly sha512: string; readonly hashes: readonly NpmOutcome[] };
    readonly workerStopsLate?: true;
    /** why: a command of the user starts the worker again, on the version just installed, while the gateway stops. */
    readonly workerStartedMeanwhile?: true;
  } = {},
) {
  const clock = new FakeClock(EPOCH);
  const filesystem = new DenyingFilesystem(options.copyDenied);
  const log: string[] = [];
  const errors: string[] = [];
  const locks: unknown[] = [];
  const sources: string[] = [];
  let stopLate: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (stopLate = resolve));
  const supervisor = new FakeProcessSupervisor([PID, UPDATER_PID]);
  supervisor.answerCommandLine(UPDATER_PID, `node ${PACKAGE_ROOT}/dist/updater/main.js`);
  const probes = {
    worker: new RoleProbe(
      "worker",
      log,
      () => undefined,
      options.workerStaysUp === true,
      options.workerDown === true,
      options.workerStopsLate === true ? late : undefined,
    ),
    gateway: new RoleProbe("gateway", log, () => {
      supervisor.markDead(PID);
      if (options.workerStartedMeanwhile === true) {
        probes.worker.listeningNow = true;
        probes.worker.running = { health: "running", version: "0.4.0" };
        void filesystem.writeFileAtomic(`${WORKER_DIRECTORY}/state.db`, "migrated meanwhile");
      }
      // why: another command started a gateway on the new version once the old one was gone.
      if (options.gatewayTakenOver === true) {
        probes.gateway.listeningNow = true;
        probes.gateway.running = { health: "running", version: "0.4.0" };
      }
    }),
  };
  if (options.gatewayReplacedEarly === true) {
    probes.gateway.running = { health: "running", version: "0.4.0" };
  }
  if (options.workerReplaced === "before the reinstall") {
    probes.worker.running = { health: "running", version: "0.4.0" };
  }
  const directories = { worker: WORKER_DIRECTORY, gateway: GATEWAY_DIRECTORY };
  for (const directory of Object.values(directories)) {
    await filesystem.mkdirp(directory);
    await filesystem.writeFileAtomic(`${directory}/state.db`, "before");
  }
  await filesystem.mkdirp(PACKAGE_ROOT);
  const npm = new (class extends FakeNpmCli {
    override async download(spec: string, folder: string): Promise<NpmOutcome> {
      await filesystem.writeFileAtomic(`${folder}/package`, spec);
      return super.download(spec, folder);
    }
    override async install(spec: string, how?: NpmInstallOptions): Promise<NpmOutcome> {
      const folder = how?.downloaded;
      // why: an offline install finds only what was downloaded, and fails as npm does without it.
      sources.push(
        folder === undefined ? "registry" : await filesystem.readFile(`${folder}/package`),
      );
      locks.push(JSON.parse(await filesystem.readFile(LOCK)));
      if (spec === "simlock@0.3.0") stopLate();
      if (spec === "simlock@0.3.0" && options.workerReplaced === "during the reinstall") {
        probes.worker.running = { health: "running", version: "0.4.0" };
      }
      return super.install(spec, how);
    }
  })({
    install: options.installs ?? [{ ok: true, output: "" }],
    downloadedHash: options.signed?.hashes ?? [],
  });
  const statesAtStart: string[] = [];
  const lines: string[] = [];
  const processes = new ScriptedProcessRunner(
    starts.map(({ role, running, code = 0, spawnFails }) => ({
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
        if (spawnFails === true) throw new Error("spawn node EAGAIN");
        probes[role].listeningNow = running !== undefined;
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
      ...(options.signed === undefined ? {} : { sha512: options.signed.sha512 }),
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
      stdout: { write: (chunk) => lines.push(chunk), on: () => undefined },
      stderr: { write: (chunk) => errors.push(chunk) },
      simlockHome: WORKER_DIRECTORY,
      ownPid: UPDATER_PID,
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
    errors: () => errors.join(""),
    exit,
    files,
    locks,
    lockLeft: await filesystem.exists(LOCK),
    statesAtStart,
    lines: () => lines.join("").trimEnd().split("\n"),
    log,
    installs: npm.calls.filter((call) => call.method === "install").map((call) => call.spec),
    downloads: npm.calls.filter((call) => call.method === "download").map((call) => call.spec),
    downloadLeft: await filesystem.exists(`${GATEWAY_DIRECTORY}/update-download`),
    sources,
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
  it("downloads and installs once, stops the worker then the gateway, starts the worker then the gateway, and rolls both back if either does not start", async () => {
    const both = await run([
      { role: "worker", running: "0.4.0" },
      { role: "gateway", running: "0.4.0" },
    ]);

    expect(both.exit, "both start").toBe(0);
    expect(both.downloads).toEqual(["simlock@0.4.0"]);
    expect(both.installs).toEqual(["simlock@0.4.0"]);
    expect(both.locks, "one lock names the update of both roles").toEqual([
      { pid: UPDATER_PID, role: "gateway", to: "0.4.0", from: "0.3.0", withWorker: true },
    ]);
    expect(both.lockLeft).toBe(false);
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
      { copyDenied: join(WORKER_DIRECTORY, "update-backup") },
    );

    expect(copyFails.exit).toBe(1);
    expect(copyFails.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(copyFails.log).toEqual(["stop:worker", "stop:gateway", "start:worker", "start:gateway"]);
    expect(await copyFails.files("update-result.json")).toMatchObject({
      worker: expect.stringContaining("were not copied"),
      gateway: expect.stringContaining("were not copied"),
    });
  });

  it("restores the worker's databases as its stop left them when the worker was started again while the gateway stopped", async () => {
    const meanwhile = await run(
      [
        { role: "worker", running: "0.4.0" },
        { role: "gateway", code: 1 },
        { role: "worker", running: "0.3.0" },
        { role: "gateway", running: "0.3.0" },
      ],
      { workerStartedMeanwhile: true },
    );

    expect(meanwhile.exit).toBe(1);
    expect(meanwhile.statesAtStart).toEqual(["migrated meanwhile", "before", "before", "before"]);
  });

  it("starts the gateway again when restoring the worker's databases fails", async () => {
    const restoreFails = await run(
      [
        { role: "worker", code: 1 },
        { role: "gateway", running: "0.3.0" },
      ],
      { copyDenied: join(WORKER_DIRECTORY, "state.db") },
    );

    expect(restoreFails.exit).toBe(1);
    expect(restoreFails.log.at(-1)).toBe("start:gateway");
    expect(restoreFails.errors()).toContain("worker: EACCES: permission denied");
  });

  it("rolls both roles back when the worker's start cannot even be spawned", async () => {
    const unspawned = await run([
      { role: "worker", spawnFails: true },
      { role: "worker", running: "0.3.0" },
      { role: "gateway", running: "0.3.0" },
    ]);

    expect(unspawned.exit).toBe(1);
    expect(unspawned.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(unspawned.log.slice(-2)).toEqual(["start:worker", "start:gateway"]);
    expect(await unspawned.files("update-result.json")).toMatchObject({
      worker: expect.stringContaining("spawn node EAGAIN"),
      gateway: expect.stringContaining("spawn node EAGAIN"),
    });
  });

  it("leaves a gateway of the new version another command started, and the install, alone when the worker does not start", async () => {
    const kept = await run([{ role: "worker", code: 1 }], { gatewayTakenOver: true });

    expect(kept.exit).toBe(1);
    expect(kept.installs, "the gateway's own files stay on its version").toEqual(["simlock@0.4.0"]);
    expect(kept.log).toEqual(["stop:worker", "stop:gateway", "start:worker"]);
    const results = await kept.files("update-result.json");
    for (const role of ["worker", "gateway"]) {
      expect(JSON.parse(results[role] ?? "{}")).toMatchObject({
        stage: "restarting",
        rolledBack: false,
        message: "the worker did not start on 0.4.0: daemon start: boom",
      });
    }
    expect(await kept.backups(), "no copy is left that nothing restores").toEqual({
      worker: false,
      gateway: false,
    });
  });

  it("says that the old version could not be put back after a worker that does not stop", async () => {
    const stuck = await run([], {
      workerStaysUp: true,
      installs: [
        { ok: true, output: "" },
        { ok: false, message: "npm error code E503" },
      ],
    });

    const message =
      "the worker did not stop within 10 minutes, and 0.3.0 was not installed again: npm error code E503";
    expect(stuck.exit).toBe(1);
    expect(stuck.log, "the gateway never stopped").toEqual(["stop:worker"]);
    expect(stuck.lines().at(-1)).toBe(JSON.stringify({ failed: { stage: "restarting", message } }));
    expect(stuck.errors()).toContain("rollback to 0.3.0 failed: npm error code E503");
    expect(JSON.parse((await stuck.files("update-result.json")).gateway ?? "{}")).toMatchObject({
      message,
      rolledBack: false,
    });
  });

  it.each([
    ["before the reinstall", ["simlock@0.4.0"], ["simlock@0.4.0"]],
    [
      "during the reinstall",
      ["simlock@0.4.0", "simlock@0.3.0", "simlock@0.4.0"],
      ["simlock@0.4.0", "registry", "simlock@0.4.0"],
    ],
  ] as const)(
    "leaves the new version under a worker another command started on it %s, from the one download, which is then removed",
    async (workerReplaced, installs, sources) => {
      const replaced = await run([], { workerStaysUp: true, workerReplaced });

      expect(replaced.exit).toBe(1);
      expect(replaced.installs).toEqual(installs);
      expect(replaced.sources).toEqual(sources);
      expect(replaced.downloads).toEqual(["simlock@0.4.0"]);
      expect(replaced.downloadLeft).toBe(false);
      expect(replaced.log, "neither daemon is touched again").toEqual(["stop:worker"]);
      expect(
        JSON.parse((await replaced.files("update-result.json")).gateway ?? "{}"),
      ).toMatchObject({
        message: "the worker did not stop within 10 minutes",
        rolledBack: false,
      });
    },
  );

  it("compares the one download of both roles with the signed hash before the worker is stopped, and again when it is put back", async () => {
    const sha512 = "ab".repeat(64);
    const right = {
      ok: true as const,
      output: `sha512-${Buffer.from(sha512, "hex").toString("base64")}`,
    };
    const wrong = { ok: true as const, output: "sha512-AAAA" };

    const refused = await run([], { signed: { sha512, hashes: [wrong] } });
    expect(refused).toMatchObject({ exit: 1, installs: [], log: [] });

    const putBack = await run([], {
      workerStaysUp: true,
      workerReplaced: "during the reinstall",
      signed: { sha512, hashes: [right, wrong] },
    });
    expect(putBack.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(putBack.errors()).toContain("is not the one Simlock's release workflow built");
  });

  it("says in both folders that the rollback itself failed, and why", async () => {
    const notInstalled = await run([{ role: "worker", code: 1 }], {
      installs: [
        { ok: true, output: "" },
        { ok: false, message: "npm error code E503" },
      ],
    });
    const notRestored = await run(
      [
        { role: "worker", code: 1 },
        { role: "gateway", running: "0.3.0" },
      ],
      { copyDenied: join(WORKER_DIRECTORY, "state.db") },
    );

    for (const [failed, why] of [
      [notInstalled, "npm error code E503"],
      [notRestored, "worker: EACCES: permission denied"],
    ] as const) {
      const results = await failed.files("update-result.json");
      for (const role of ["worker", "gateway"]) {
        const result = JSON.parse(results[role] ?? "{}") as { message: string };
        expect(result).toMatchObject({ stage: "restarting", rolledBack: false });
        expect(result.message).toContain("0.4.0 did not start: daemon start: boom");
        expect(result.message).toContain(`rollback to 0.3.0 failed: ${why}`);
      }
    }
  });

  it("starts a worker again that stopped only after its 10 minutes", async () => {
    const late = await run([{ role: "worker", running: "0.3.0" }], { workerStopsLate: true });

    expect(late.exit).toBe(1);
    expect(late.installs).toEqual(["simlock@0.4.0", "simlock@0.3.0"]);
    expect(late.log).toEqual(["stop:worker", "start:worker"]);
  });

  it("keeps the install a gateway of the new version runs from when the worker does not stop", async () => {
    const replaced = await run([], { workerStaysUp: true, gatewayReplacedEarly: true });

    expect(replaced.exit).toBe(1);
    expect(replaced.installs, "nothing is put back under it").toEqual(["simlock@0.4.0"]);
    expect(replaced.log).toEqual(["stop:worker"]);
    expect(JSON.parse((await replaced.files("update-result.json")).gateway ?? "{}")).toMatchObject({
      message: "the worker did not stop within 10 minutes",
      rolledBack: false,
    });
  });
});
