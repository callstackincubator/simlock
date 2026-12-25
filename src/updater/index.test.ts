import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { promiseState } from "../test-support/promise-state.js";
import { FakeClock } from "../ports/clock/index.js";
import {
  FakeNpmCli,
  resolveDaemonSocketPath,
  type DaemonRole,
  type NpmInstallOptions,
  type NpmOutcome,
} from "../ports/service/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { MemoryFilesystem, NodeFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import {
  checkInstall,
  createDaemonProbe,
  parseUpdaterArgs,
  readRestart,
  runUpdater,
  type DaemonProbe,
} from "./index.js";

const PACKAGE_ROOT = "/global/node_modules/simlock";
// why: the updater joins the package root with the host's `join`, so a Windows host has backslashes.
const CLI = join(PACKAGE_ROOT, "dist", "cli", "main.js");
const PID = 4242;
const DAEMON_LINE = `/usr/bin/node ${join(PACKAGE_ROOT, "dist", "daemon", "main.js")}`;
const UPDATER_LINE = `/usr/bin/node ${join(PACKAGE_ROOT, "dist", "updater", "main.js")} --restart`;
/** why: the folder both roles share, where the updater keeps its lock, and its own pid. */
const HOME = { simlockHome: "/home/.simlock", ownPid: 777 };
const EPOCH = 1_700_000_000_000;

class StopRecordingNpm extends FakeNpmCli {
  readonly stopsBeforeInstall: number[] = [];
  probe: FakeProbe | undefined;
  onInstall: (() => Promise<void>) | undefined;

  override async install(spec: string, options?: NpmInstallOptions): Promise<NpmOutcome> {
    await this.onInstall?.();
    this.stopsBeforeInstall.push(this.probe?.stops ?? -1);
    return super.install(spec, options);
  }
}

class FakeProbe implements DaemonProbe {
  stops = 0;
  oldDaemonListening = true;
  newDaemon: { health: string; version: string } | "hangs" | undefined;
  onStop: (() => Promise<void>) | undefined;
  drain: (() => void) | undefined;

  constructor(
    private readonly staysUp = false,
    private readonly stopNeverReturns = false,
  ) {}

  async stop(): Promise<void> {
    this.stops += 1;
    await this.onStop?.();
    if (!this.staysUp) this.drain?.();
    if (this.stopNeverReturns) await new Promise(() => undefined);
  }

  // why: models a real stopping daemon: it holds the socket (accepting, then closing, connections) until it exits, and never completes a handshake again.
  async listening(): Promise<boolean> {
    return this.oldDaemonListening;
  }

  async state(): Promise<{ health: string; version: string } | undefined> {
    if (this.newDaemon === "hangs") return new Promise(() => undefined);
    return this.newDaemon;
  }
}

/** why: the old daemon as the kernel sees it: its command line proves what it is, and a SIGKILL ends it and frees its socket. */
class OldDaemonSupervisor extends FakeProcessSupervisor {
  constructor(private readonly probe: FakeProbe) {
    super([PID]);
    this.answerCommandLine(PID, DAEMON_LINE);
  }

  override signal(pid: number, signal: NodeJS.Signals): void {
    super.signal(pid, signal);
    this.markDead(pid);
    this.probe.oldDaemonListening = false;
  }
}

interface StartSpec {
  readonly daemon: { health: string; version: string } | "hangs" | null;
  readonly hangs?: boolean;
  readonly result?: { code: number; stderr: string };
}

interface Scenario {
  readonly name: string;
  readonly role?: DaemonRole;
  readonly download?: readonly NpmOutcome[];
  readonly install?: readonly NpmOutcome[];
  readonly oldDaemonStaysUp?: boolean;
  readonly daemonStopNeverReturns?: boolean;
  readonly oldDaemonDrainsMs?: number;
  readonly serviceRestartsDaemonDuringRollbackInstall?: boolean;
  readonly starts?: readonly StartSpec[];
  readonly expected: {
    readonly stdout: readonly string[];
    readonly exit: number;
    readonly installs: readonly string[];
    readonly stops: number;
    readonly startArgs: readonly (readonly string[])[];
    readonly signals: readonly string[];
    readonly waitedAtLeastMs: number;
    readonly waitedAtMostMs?: number;
    readonly stderr?: readonly string[];
    readonly stopsBeforeEachInstall?: readonly number[];
    readonly oldDaemonGoneAtEveryStart?: boolean;
    readonly database?: {
      readonly copiedBeforeStart: string;
      readonly restoredBeforeRollbackStart?: string;
      readonly liveDuringRollbackInstall?: string;
      readonly liveWhenRestartedDaemonStopped?: string;
      readonly liveAtEnd?: string;
      readonly filesRestored?: boolean;
      readonly backupLeft: boolean;
    };
    readonly resultFile?: {
      readonly stage?: "installing";
      readonly message: string;
      readonly mode: number;
    };
  };
}

// why: a worker's start is local, so a `SIMLOCK_URL` left in the daemon's environment cannot make it remote; a gateway's is not.
const started = (...extra: string[]): readonly string[] =>
  extra.includes("--gateway")
    ? [CLI, "daemon", "start", ...extra]
    : [CLI, "--local", "daemon", "start", ...extra];

const SCENARIOS: readonly Scenario[] = [
  {
    name: "latest installed and started",
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 0,
      installs: ["simlock@0.4.0"],
      stops: 1,
      startArgs: [started()],
      signals: [],
      waitedAtLeastMs: 0,
      database: { copiedBeforeStart: "original", backupLeft: false },
    },
  },
  {
    name: "the download fails",
    download: [{ ok: false, message: "npm error code ENOSPC" }],
    expected: {
      stdout: [
        '{"stage":"installing"}',
        '{"failed":{"stage":"installing","message":"npm error code ENOSPC"}}',
      ],
      stderr: ["update to 0.4.0 failed: npm error code ENOSPC"],
      resultFile: { stage: "installing", message: "npm error code ENOSPC", mode: 0o600 },
      exit: 1,
      installs: [],
      stops: 0,
      startArgs: [],
      signals: [],
      waitedAtLeastMs: 0,
    },
  },
  {
    name: "npm fails",
    install: [{ ok: false, message: "npm error 404 simlock@0.4.0 is not in this registry" }],
    expected: {
      stdout: [
        '{"stage":"installing"}',
        '{"failed":{"stage":"installing","message":"npm error 404 simlock@0.4.0 is not in this registry"}}',
      ],
      stderr: ["update to 0.4.0 failed: npm error 404 simlock@0.4.0 is not in this registry"],
      resultFile: {
        stage: "installing",
        message: "npm error 404 simlock@0.4.0 is not in this registry",
        mode: 0o600,
      },
      exit: 1,
      installs: ["simlock@0.4.0"],
      stops: 0,
      startArgs: [],
      signals: [],
      waitedAtLeastMs: 0,
    },
  },
  {
    name: "old daemon still answering after 10 minutes",
    oldDaemonStaysUp: true,
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 0,
      installs: ["simlock@0.4.0"],
      stops: 1,
      startArgs: [started()],
      signals: [`${PID}:SIGKILL`],
      waitedAtLeastMs: 600_000,
    },
  },
  {
    name: "daemon.stop never returns",
    daemonStopNeverReturns: true,
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 0,
      installs: ["simlock@0.4.0"],
      stops: 1,
      startArgs: [started()],
      signals: [],
      waitedAtLeastMs: 30_000,
      waitedAtMostMs: 40_000,
    },
  },
  {
    name: "new version not running within 2 minutes",
    starts: [{ daemon: null }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      waitedAtMostMs: 130_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "new daemon running another version than the one installed",
    starts: [{ daemon: { health: "running", version: "0.3.9" } }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 2,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "--gateway",
    role: "gateway",
    starts: [{ daemon: null }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started("--gateway"), started("--gateway")],
      signals: [],
      waitedAtLeastMs: 120_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "new version reports health failed",
    starts: [{ daemon: { health: "failed", version: "0.4.0" } }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 2,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 0,
      resultFile: { message: "0.4.0 did not start: health failed", mode: 0o600 },
    },
  },
  {
    name: "daemon start exits non-zero",
    starts: [{ daemon: null, result: { code: 1, stderr: "port busy" } }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 0,
      resultFile: { message: "0.4.0 did not start: daemon start: port busy", mode: 0o600 },
    },
  },
  {
    name: "rollback install fails too",
    starts: [{ daemon: null }],
    install: [
      { ok: true, output: "" },
      { ok: false, message: "npm error EACCES" },
    ],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      stderr: ["rollback to 0.3.0 failed: npm error EACCES"],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "rolled-back daemon does not start either",
    starts: [{ daemon: null }, { daemon: null }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      stderr: ["rollback to 0.3.0 failed: did not answer within 2 minutes"],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 240_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "rollback restores the database copy",
    starts: [{ daemon: null }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      database: {
        copiedBeforeStart: "original",
        restoredBeforeRollbackStart: "original",
        liveDuringRollbackInstall: "migrated",
        filesRestored: true,
        backupLeft: false,
      },
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "new daemon alive but starting after 2 minutes",
    starts: [{ daemon: { health: "starting", version: "0.4.0" } }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 2,
      stopsBeforeEachInstall: [0, 2],
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "old daemon accepted daemon.stop and is still settling",
    oldDaemonDrainsMs: 90_000,
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 0,
      installs: ["simlock@0.4.0"],
      stops: 1,
      startArgs: [started()],
      signals: [],
      waitedAtLeastMs: 90_000,
      oldDaemonGoneAtEveryStart: true,
      database: { copiedBeforeStart: "original", backupLeft: false },
    },
  },
  {
    name: "new daemon ignores daemon.stop for 10 minutes",
    oldDaemonStaysUp: true,
    starts: [{ daemon: { health: "starting", version: "0.4.0" } }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 3,
      stderr: [
        "rollback to 0.3.0 failed: a daemon still holds the socket, so the database copy was not restored",
      ],
      startArgs: [started()],
      signals: [`${PID}:SIGKILL`],
      waitedAtLeastMs: 1_920_000,
      database: { copiedBeforeStart: "original", liveAtEnd: "migrated", backupLeft: true },
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "the service restarts a daemon during the rollback install",
    serviceRestartsDaemonDuringRollbackInstall: true,
    starts: [{ daemon: null }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      stderr: [],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 2,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      database: {
        copiedBeforeStart: "original",
        restoredBeforeRollbackStart: "original",
        liveWhenRestartedDaemonStopped: "migrated",
        filesRestored: true,
        backupLeft: false,
      },
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "new daemon holds the socket and never answers",
    starts: [{ daemon: "hangs" }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      waitedAtMostMs: 200_000,
      resultFile: { message: "0.4.0 did not start: did not answer within 2 minutes", mode: 0o600 },
    },
  },
  {
    name: "daemon start never exits",
    starts: [{ daemon: null, hangs: true }],
    expected: {
      stdout: ['{"stage":"installing"}', '{"stage":"restarting"}'],
      exit: 1,
      installs: ["simlock@0.4.0", "simlock@0.3.0"],
      stops: 1,
      startArgs: [started(), started()],
      signals: [],
      waitedAtLeastMs: 120_000,
      waitedAtMostMs: 200_000,
      resultFile: {
        message: "0.4.0 did not start: daemon start: did not exit within 2 minutes",
        mode: 0o600,
      },
    },
  },
];

const DATABASE_NAMES = [
  "state.db",
  "state.db-wal",
  "state.db-shm",
  "history.db",
  "history.db-wal",
  "history.db-shm",
];

async function settle<T>(promise: Promise<T>, clock: FakeClock): Promise<T> {
  const state = promiseState(promise);
  for (let step = 0; step < 2_000 && state.state === "pending"; step += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock.advance(1_000);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (state.state === "rejected") await promise;
  expect(state.state).toBe("fulfilled");
  return promise;
}

type Expected = Scenario["expected"];

async function expectDatabase(
  database: NonNullable<Expected["database"]>,
  seen: {
    readonly filesystem: MemoryFilesystem;
    readonly statePath: string;
    readonly backupPath: string;
    readonly copiedBeforeStart: readonly string[];
    readonly liveAtStart: readonly string[];
    readonly liveAtInstall: readonly string[];
    readonly liveAtStop: readonly string[];
    readonly liveFiles: () => Promise<Record<string, string | undefined>>;
  },
): Promise<void> {
  expect(seen.copiedBeforeStart).toEqual([database.copiedBeforeStart]);
  expect(await seen.filesystem.exists(seen.backupPath)).toBe(database.backupLeft);
  if (database.restoredBeforeRollbackStart !== undefined) {
    expect(seen.liveAtStart[1]).toBe(database.restoredBeforeRollbackStart);
  }
  if (database.liveWhenRestartedDaemonStopped !== undefined) {
    expect(seen.liveAtStop.at(-1)).toBe(database.liveWhenRestartedDaemonStopped);
  }
  if (database.filesRestored === true) {
    // why: every file the backup held is back and the one it lacked (history.db-wal, written by the new version) is gone.
    expect(await seen.liveFiles()).toEqual({
      "state.db": "original",
      "state.db-wal": "wal original",
      "state.db-shm": "shm original",
      "history.db": "history",
      "history.db-wal": undefined,
      "history.db-shm": "history shm",
    });
  }
  if (database.liveAtEnd !== undefined) {
    expect(await seen.filesystem.readFile(seen.statePath)).toBe(database.liveAtEnd);
  }
  if (database.liveDuringRollbackInstall !== undefined) {
    expect(seen.liveAtInstall[1]).toBe(database.liveDuringRollbackInstall);
  }
}

async function expectResultFile(
  expected: Expected,
  seen: {
    readonly filesystem: MemoryFilesystem;
    readonly resultPath: string;
    readonly clock: FakeClock;
    readonly fileAtRollbackStart: readonly boolean[];
  },
): Promise<void> {
  const { filesystem, resultPath, clock } = seen;
  if (expected.resultFile === undefined) {
    expect(await filesystem.exists(resultPath)).toBe(false);
    return;
  }
  const written = JSON.parse(await filesystem.readFile(resultPath)) as { at: number };
  const rollbackFailed = expected.stderr?.filter((line) => line.startsWith("rollback to")) ?? [];
  expect(written).toEqual({
    from: "0.3.0",
    to: "0.4.0",
    stage: expected.resultFile.stage ?? "restarting",
    message: [expected.resultFile.message, ...rollbackFailed].join("; "),
    at: expect.any(Number),
    rolledBack: expected.resultFile.stage === undefined && rollbackFailed.length === 0,
  });
  expect(written.at).toBeGreaterThanOrEqual(EPOCH);
  expect(written.at).toBeLessThanOrEqual(clock.now());
  expect((await filesystem.stat(resultPath)).mode).toBe(expected.resultFile.mode);
  expect(seen.fileAtRollbackStart).toEqual([false, true].slice(0, expected.startArgs.length));
}

describe("runUpdater", () => {
  it.each(SCENARIOS)(
    "installs, restarts, and reports each stage on its pipe: $name",
    async ({
      role = "worker",
      download,
      install,
      oldDaemonStaysUp,
      daemonStopNeverReturns,
      oldDaemonDrainsMs,
      serviceRestartsDaemonDuringRollbackInstall,
      starts = [],
      expected,
    }) => {
      const clock = new FakeClock(EPOCH);
      const filesystem = new MemoryFilesystem();
      const dataDirectory = role === "gateway" ? "/home/.simlock/gateway" : "/home/.simlock";
      await filesystem.mkdirp(dataDirectory);
      await filesystem.mkdirp(PACKAGE_ROOT);
      const resultPath = `${dataDirectory}/update-result.json`;
      const fileAtRollbackStart: boolean[] = [];
      const statePath = `${dataDirectory}/state.db`;
      const backupPath = `${dataDirectory}/update-backup`;
      await filesystem.writeFileAtomic(statePath, "original");
      await filesystem.writeFileAtomic(`${dataDirectory}/history.db`, "history");
      await filesystem.writeFileAtomic(`${statePath}-wal`, "wal original");
      await filesystem.writeFileAtomic(`${statePath}-shm`, "shm original");
      await filesystem.writeFileAtomic(`${dataDirectory}/history.db-shm`, "history shm");
      const copiedBeforeStart: string[] = [];
      const liveAtStart: string[] = [];
      const liveAtInstall: string[] = [];
      const liveAtStop: string[] = [];
      const npm = new StopRecordingNpm({
        ...(download === undefined ? {} : { download }),
        ...(install === undefined ? {} : { install }),
      });
      const probe = new FakeProbe(oldDaemonStaysUp, daemonStopNeverReturns);
      npm.probe = probe;
      const supervisor = new OldDaemonSupervisor(probe);
      probe.drain = () => {
        const exit = () => {
          probe.oldDaemonListening = false;
          supervisor.markDead(PID);
        };
        if (oldDaemonDrainsMs === undefined) exit();
        else clock.setTimer(oldDaemonDrainsMs, exit);
      };
      const oldDaemonGoneAtStart: boolean[] = [];
      probe.onStop = async () => {
        liveAtStop.push(await filesystem.readFile(statePath));
      };
      npm.onInstall = async () => {
        liveAtInstall.push(await filesystem.readFile(statePath));
        if (serviceRestartsDaemonDuringRollbackInstall === true && liveAtInstall.length === 2) {
          probe.oldDaemonListening = true;
          probe.newDaemon = { health: "running", version: "0.3.0" };
        }
      };
      const processes = new ScriptedProcessRunner(
        expected.startArgs.map((args, index) => ({
          match: { command: process.execPath, args },
          result: { stdout: "", ...(starts[index]?.result ?? { code: 0, stderr: "" }) },
          ...(starts[index]?.hangs === true ? { hangs: true } : {}),
          onSpawn: () => {
            oldDaemonGoneAtStart.push(!probe.oldDaemonListening && !supervisor.isAlive(PID));
            const spec = starts[index];
            // why: only a daemon that ignores daemon.stop has to be seen holding the socket here.
            if (oldDaemonStaysUp === true && spec?.daemon != null) probe.oldDaemonListening = true;
            probe.newDaemon =
              spec === undefined
                ? { health: "running", version: index === 0 ? "0.4.0" : "0.3.0" }
                : spec.daemon === null
                  ? undefined
                  : spec.daemon;
            void filesystem.exists(resultPath).then((exists) => fileAtRollbackStart.push(exists));
            void (async () => {
              liveAtStart.push(await filesystem.readFile(statePath));
              if (index === 0) {
                copiedBeforeStart.push(
                  (await filesystem.exists(`${backupPath}/state.db`))
                    ? await filesystem.readFile(`${backupPath}/state.db`)
                    : "missing",
                );
                await filesystem.writeFileAtomic(statePath, "migrated");
                await filesystem.writeFileAtomic(`${statePath}-wal`, "written by the new version");
                await filesystem.writeFileAtomic(`${dataDirectory}/history.db-wal`, "new version");
                await filesystem.writeFileAtomic(`${statePath}-shm`, "new version");
                await filesystem.writeFileAtomic(`${dataDirectory}/history.db-shm`, "new version");
              }
            })();
          },
        })),
      );
      const lines: string[] = [];
      const errors: string[] = [];

      const exit = await settle(
        runUpdater({
          from: "0.3.0",
          to: "0.4.0",
          role,
          pid: PID,
          npm,
          probe,
          processes,
          supervisor,
          filesystem,
          clock,
          packageRoot: PACKAGE_ROOT,
          ...HOME,
          dataDirectory,
          stdout: { write: (chunk) => lines.push(chunk), on: () => undefined },
          stderr: { write: (chunk) => errors.push(chunk) },
        }),
        clock,
      );

      expect(lines.join("").trimEnd().split("\n")).toEqual(expected.stdout);
      expect(errors.join("").split("\n").filter(Boolean)).toEqual(expected.stderr ?? []);
      expect(exit).toBe(expected.exit);
      expect(
        npm.calls.filter((call) => call.method === "install").map((call) => call.spec),
      ).toEqual(expected.installs);
      expect(probe.stops).toBe(expected.stops);
      if (expected.stopsBeforeEachInstall !== undefined) {
        expect(npm.stopsBeforeInstall).toEqual(expected.stopsBeforeEachInstall);
      }
      if (expected.oldDaemonGoneAtEveryStart === true) {
        expect(oldDaemonGoneAtStart).toEqual([true]);
      }
      expect(processes.calls.map((call) => call.args)).toEqual(expected.startArgs);
      expect(supervisor.signals.map((sent) => `${sent.pid}:${sent.signal}`)).toEqual(
        expected.signals,
      );
      expect(clock.now()).toBeGreaterThanOrEqual(EPOCH + expected.waitedAtLeastMs);
      if (expected.waitedAtMostMs !== undefined) {
        expect(clock.now()).toBeLessThanOrEqual(EPOCH + expected.waitedAtMostMs);
      }
      if (expected.database !== undefined) {
        await expectDatabase(expected.database, {
          filesystem,
          statePath,
          backupPath,
          copiedBeforeStart,
          liveAtStart,
          liveAtInstall,
          liveAtStop,
          liveFiles: async () =>
            Object.fromEntries(
              await Promise.all(
                DATABASE_NAMES.map(async (name) => [
                  name,
                  (await filesystem.exists(`${dataDirectory}/${name}`))
                    ? await filesystem.readFile(`${dataDirectory}/${name}`)
                    : undefined,
                ]),
              ),
            ),
        });
      }
      await expectResultFile(expected, { filesystem, resultPath, clock, fileAtRollbackStart });
    },
  );

  it("a rollback restores the database files its own backup took, not sidecars an earlier failed rollback left in update-backup", async () => {
    const clock = new FakeClock(EPOCH);
    const filesystem = new MemoryFilesystem();
    const dataDirectory = "/home/.simlock";
    const backupPath = `${dataDirectory}/update-backup`;
    await filesystem.mkdirp(dataDirectory);
    await filesystem.mkdirp(PACKAGE_ROOT);
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db`, "state at attempt 1");
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db-wal`, "state wal at attempt 1");
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db-shm`, "state shm at attempt 1");
    await filesystem.writeFileAtomic(`${dataDirectory}/history.db`, "history at attempt 1");
    await filesystem.writeFileAtomic(`${dataDirectory}/history.db-wal`, "history wal at attempt 1");
    const update = async (
      to: string,
      install: readonly NpmOutcome[],
      starts: readonly { code: number; running?: string }[],
    ) => {
      const probe = new FakeProbe();
      const supervisor = new OldDaemonSupervisor(probe);
      probe.drain = () => {
        probe.oldDaemonListening = false;
        supervisor.markDead(PID);
      };
      const processes = new ScriptedProcessRunner(
        starts.map(({ code, running }) => ({
          match: { command: process.execPath, args: started() },
          result: { code, stdout: "", stderr: code === 0 ? "" : "boom" },
          onSpawn: () => {
            probe.newDaemon =
              running === undefined ? undefined : { health: "running", version: running };
          },
        })),
      );
      const errors: string[] = [];
      const exit = await settle(
        runUpdater({
          from: "0.3.0",
          to,
          role: "worker",
          pid: PID,
          npm: new FakeNpmCli({ install }),
          probe,
          processes,
          supervisor,
          filesystem,
          clock,
          packageRoot: PACKAGE_ROOT,
          ...HOME,
          dataDirectory,
          stdout: { write: () => undefined, on: () => undefined },
          stderr: { write: (chunk) => errors.push(chunk) },
        }),
        clock,
      );
      return { exit, errors: errors.join("").split("\n").filter(Boolean) };
    };

    const first = await update(
      "0.4.0",
      [
        { ok: true, output: "" },
        { ok: false, message: "registry down" },
      ],
      [{ code: 1 }],
    );
    expect(first).toEqual({ exit: 1, errors: ["rollback to 0.3.0 failed: registry down"] });
    expect(await filesystem.exists(`${backupPath}/state.db-wal`)).toBe(true);

    // why: a clean stop checkpoints the WAL, so the second backup finds no live sidecars to copy over the stale ones.
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db`, "state at attempt 2");
    await filesystem.writeFileAtomic(`${dataDirectory}/history.db`, "history at attempt 2");
    for (const name of ["state.db-wal", "state.db-shm", "history.db-wal"]) {
      await filesystem.rm(`${dataDirectory}/${name}`);
    }

    const second = await update(
      "0.5.0",
      [{ ok: true, output: "" }],
      [{ code: 1 }, { code: 0, running: "0.3.0" }],
    );
    expect(second).toEqual({ exit: 1, errors: [] });

    const live = Object.fromEntries(
      await Promise.all(
        DATABASE_NAMES.map(async (name) => [
          name,
          (await filesystem.exists(`${dataDirectory}/${name}`))
            ? await filesystem.readFile(`${dataDirectory}/${name}`)
            : undefined,
        ]),
      ),
    );
    expect(live).toEqual({
      "state.db": "state at attempt 2",
      "state.db-wal": undefined,
      "state.db-shm": undefined,
      "history.db": "history at attempt 2",
      "history.db-wal": undefined,
      "history.db-shm": undefined,
    });
  });
});

describe("runUpdater after the user stopped the daemon that started it", () => {
  const UPDATER_LINE = `/usr/bin/node ${join(PACKAGE_ROOT, "dist", "updater", "main.js")}`;
  const LOCK = `${HOME.simlockHome}/updater.json`;

  interface Held {
    readonly pid: number;
    readonly line?: string;
    readonly endsAfterMs?: number;
    readonly daemonEndsAfterMs?: number;
  }

  const holdLock = async (
    { pid, line, endsAfterMs, daemonEndsAfterMs }: Held,
    ports: {
      readonly clock: FakeClock;
      readonly filesystem: MemoryFilesystem;
      readonly supervisor: FakeProcessSupervisor;
    },
  ): Promise<void> => {
    const { clock, filesystem, supervisor } = ports;
    await filesystem.writeFileAtomic(LOCK, JSON.stringify({ pid, role: "worker", to: "0.3.9" }));
    if (line !== undefined) {
      supervisor.markAlive(pid);
      supervisor.answerCommandLine(pid, line);
    }
    if (endsAfterMs !== undefined) clock.setTimer(endsAfterMs, () => supervisor.markDead(pid));
    if (daemonEndsAfterMs !== undefined) {
      clock.setTimer(daemonEndsAfterMs, () => supervisor.markDead(PID));
    }
  };

  const breakPipe = (pipe: EventEmitter, how: "throws" | "emits" = "emits"): void => {
    if (how === "throws") throw new Error("write EPIPE");
    // why: a broken pipe tells of itself after the write returned.
    setImmediate(() => pipe.emit("error", new Error("write EPIPE")));
  };

  const supervisorOf = (
    running: readonly { readonly pid: number; readonly line: string }[] = [],
  ): FakeProcessSupervisor => {
    const supervisor = new FakeProcessSupervisor(running.map(({ pid }) => pid));
    for (const { pid, line } of running) supervisor.answerCommandLine(pid, line);
    return supervisor;
  };

  const readResult = async (filesystem: MemoryFilesystem, path: string): Promise<unknown> =>
    (await filesystem.exists(path)) ? JSON.parse(await filesystem.readFile(path)) : undefined;

  const partsOf = (role: DaemonRole) => {
    const gateway = role === "gateway";
    const args = started(...(gateway ? ["--gateway"] : []));
    return {
      dataDirectory: gateway ? "/home/.simlock/gateway" : "/home/.simlock",
      start: { match: { command: process.execPath, args } },
    };
  };

  const orphan = async (
    spec: {
      readonly role?: DaemonRole;
      readonly download?: NpmOutcome | "rejects";
      readonly install?: readonly NpmOutcome[];
      /** why: whether each version npm installs starts, by its order. */
      readonly runs?: readonly boolean[];
      readonly pipe?: "throws" | "emits";
      readonly uninstalledBeforeStart?: boolean;
      readonly lock?: Held;
      /** why: updaters that run but hold no lock yet. */
      readonly others?: readonly { readonly pid: number; readonly line: string }[];
      readonly filesystem?: MemoryFilesystem;
      readonly sha512?: string;
      /** why: what npm says of the hash it holds the download to. */
      readonly hash?: NpmOutcome;
      readonly duringInstall?: (filesystem: MemoryFilesystem) => Promise<void>;
    } = {},
  ) => {
    const role = spec.role ?? "worker";
    const clock = new FakeClock(EPOCH);
    const filesystem = spec.filesystem ?? new MemoryFilesystem();
    const { dataDirectory, start } = partsOf(role);
    await filesystem.mkdirp(dataDirectory);
    await filesystem.mkdirp(PACKAGE_ROOT);
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db`, "original");
    const supervisor = supervisorOf(spec.others);
    if (spec.lock !== undefined) await holdLock(spec.lock, { clock, filesystem, supervisor });
    let running: { health: string; version: string } | undefined;
    const probe: DaemonProbe = {
      stop: async () => {
        supervisor.markDead(PID);
        // why: a stopped daemon took its admin.token with it.
        if (running === undefined) throw new Error("ENOENT: admin.token");
        running = undefined;
      },
      listening: async () => running !== undefined,
      state: async () => running,
    };
    const lockDuringInstall: unknown[] = [];
    const downloads: unknown[] = [];
    const sources: string[] = [];
    const npm = new (class extends FakeNpmCli {
      override async download(what: string, folder: string): Promise<NpmOutcome> {
        const { mode } = await filesystem.stat(folder);
        downloads.push({ what, mode, found: await filesystem.readdir(folder) });
        await filesystem.writeFileAtomic(`${folder}/package`, what);
        if (spec.download === "rejects") throw new Error("spawn node EAGAIN");
        return spec.download ?? super.download(what, folder);
      }
      override async install(what: string, options?: NpmInstallOptions): Promise<NpmOutcome> {
        lockDuringInstall.push(JSON.parse(await filesystem.readFile(LOCK)));
        const folder = options?.downloaded;
        // why: an offline install finds only what was downloaded, and fails as npm does without it.
        sources.push(
          folder === undefined ? "registry" : await filesystem.readFile(`${folder}/package`),
        );
        await spec.duringInstall?.(filesystem);
        return super.install(what, options);
      }
    })({
      ...(spec.install === undefined ? {} : { install: spec.install }),
      ...(spec.hash === undefined ? {} : { downloadedHash: [spec.hash] }),
    });
    const runs = spec.runs ?? [true];
    const processes = new ScriptedProcessRunner(
      runs.map((works, index) => ({
        ...start,
        result: { code: works ? 0 : 1, stdout: "", stderr: works ? "" : "broken" },
        onSpawn: async () => {
          if (works) running = { health: "running", version: index === 0 ? "0.4.0" : "0.3.0" };
          if (spec.uninstalledBeforeStart === true) await filesystem.rm(PACKAGE_ROOT);
        },
      })),
    );
    const pipe = new EventEmitter();
    const errors: string[] = [];
    const lines: string[] = [];
    const exit = await settle(
      runUpdater({
        from: "0.3.0",
        to: "0.4.0",
        ...(spec.sha512 === undefined ? {} : { sha512: spec.sha512 }),
        role,
        pid: PID,
        npm,
        probe,
        processes,
        supervisor,
        filesystem,
        clock,
        packageRoot: PACKAGE_ROOT,
        ...HOME,
        dataDirectory,
        stdout: {
          write: (chunk) => {
            lines.push(chunk);
            breakPipe(pipe, spec.pipe);
          },
          on: (event, listener) => pipe.on(event, listener),
        },
        stderr: { write: (chunk) => errors.push(chunk) },
      }),
      clock,
    );
    return {
      exit,
      errors,
      lines,
      lockDuringInstall,
      running: running?.version,
      installs: npm.calls.filter((call) => call.method === "install").map((call) => call.spec),
      calls: npm.calls.map((call) => `${call.method} ${call.spec ?? ""}`),
      downloads,
      sources,
      daemonAsked: () => supervisor.isAlive(PID) === false,
      lockLeft: await filesystem.exists(LOCK),
      result: await readResult(filesystem, `${dataDirectory}/update-result.json`),
    };
  };

  const denied = (path: string) =>
    Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
  // why: the updater joins its paths with the host's `join`, so a Windows host has backslashes.
  const slashed = (path: string) => path.replaceAll("\\", "/");

  it("starts the new version, or rolls back one that does not start, with its pipe broken and no daemon left to stop, on a worker and on a gateway", async () => {
    for (const role of ["worker", "gateway"] as const) {
      for (const pipe of ["throws", "emits"] as const) {
        const good = await orphan({ role, pipe });
        expect(good, `${role}, ${pipe}`).toMatchObject({
          exit: 0,
          running: "0.4.0",
          installs: ["simlock@0.4.0"],
          result: undefined,
          lockLeft: false,
        });
        const broken = await orphan({ role, pipe, runs: [false, true] });
        expect(broken, `${role}, ${pipe}`).toMatchObject({
          exit: 1,
          running: "0.3.0",
          installs: ["simlock@0.4.0", "simlock@0.3.0"],
          result: { stage: "restarting", message: "0.4.0 did not start: daemon start: broken" },
          lockLeft: false,
        });
      }
    }
  });

  it("a failed install starts no daemon and leaves its failure in the result file and the log", async () => {
    const failed = await orphan({ install: [{ ok: false, message: "npm error E404" }] });
    expect(failed).toMatchObject({
      exit: 1,
      running: undefined,
      errors: ["update to 0.4.0 failed: npm error E404\n"],
      result: { stage: "installing", from: "0.3.0", to: "0.4.0", message: "npm error E404" },
      lockLeft: false,
    });
  });

  // why: `writtenBeside` lists what was written while the role's own download still took room.
  const withLeftDownloads = async (folders: readonly string[], own: string) => {
    const writtenBeside: string[] = [];
    const filesystem = new (class extends MemoryFilesystem {
      override async writeFileAtomic(path: string, contents: string): Promise<void> {
        const watched = /update-(result|backup)/.test(path);
        if (watched && (await this.exists(own))) writtenBeside.push(slashed(path));
        await super.writeFileAtomic(path, contents);
      }
    })();
    for (const folder of folders) {
      await filesystem.mkdirp(`${folder}/cache`);
      await filesystem.writeFileAtomic(`${folder}/cache/left`, "left");
    }
    return { filesystem, writtenBeside };
  };

  it("downloads a new version into an owner-only folder emptied of what a killed updater of either role left, installs it from there, takes the old one from the registry, and removes the folder however it ends, before it writes to a disk that may be full", async () => {
    const folders = ["/home/.simlock", "/home/.simlock/gateway"].map(
      (directory) => `${directory}/update-download`,
    );
    const failed = { ok: false as const, message: "npm error E404" };
    const cases = [
      { name: "works", sources: ["simlock@0.4.0"] },
      { name: "the download fails", download: failed, sources: [], message: failed.message },
      {
        name: "npm cannot be started",
        download: "rejects" as const,
        sources: [],
        message: "spawn node EAGAIN",
      },
      {
        name: "the install fails",
        install: [failed],
        sources: ["simlock@0.4.0"],
        message: failed.message,
      },
      {
        name: "rolled back",
        runs: [false, true],
        sources: ["simlock@0.4.0", "registry"],
        message: "0.4.0 did not start: daemon start: broken",
      },
      {
        name: "uninstalled",
        runs: [false],
        uninstalledBeforeStart: true,
        sources: ["simlock@0.4.0"],
      },
    ];
    const rows = cases.flatMap((spec) => [
      { ...spec, role: "worker" as const, own: folders[0] ?? "" },
      { ...spec, role: "gateway" as const, own: folders[1] ?? "" },
    ]);
    for (const { name, sources, message, own, ...spec } of rows) {
      const { filesystem, writtenBeside } = await withLeftDownloads(folders, own);
      const seen = await orphan({ ...spec, filesystem });
      const what = `${name}, ${spec.role}`;
      expect(seen.downloads, what).toEqual([{ what: "simlock@0.4.0", mode: 0o700, found: [] }]);
      expect(seen.sources, what).toEqual(sources);
      expect(seen.result, what).toEqual(
        message === undefined ? undefined : expect.objectContaining({ message }),
      );
      expect(writtenBeside, what).toEqual([]);
      const left = await Promise.all(folders.map((folder) => filesystem.exists(folder)));
      expect(left, what).toEqual([false, false]);
    }
  });

  it("installs a download only when npm holds it to the very hash that was signed, and else ends at installing with the old install and the old daemon untouched", async () => {
    const sha512 = "ab".repeat(64);
    const base64 = Buffer.from(sha512, "hex").toString("base64");
    const others = [{ pid: PID, line: DAEMON_LINE }];
    const hash = (output: string) => ({ ok: true as const, output });

    const signed = await orphan({ sha512, hash: hash(`sha512-${base64}`), runs: [false, true] });
    expect(signed.calls, "the old version that is put back is not compared").toEqual([
      "download simlock@0.4.0",
      "downloadedHash simlock@0.4.0",
      "install simlock@0.4.0",
      "install simlock@0.3.0",
    ]);
    const unchecked = await orphan({ others });
    expect(unchecked.calls, "with the check off npm is not asked for the hash").toEqual([
      "download simlock@0.4.0",
      "install simlock@0.4.0",
    ]);

    const changed = "the downloaded package is not the one Simlock's release workflow built";
    const refusals: readonly (readonly [NpmOutcome, string])[] = [
      [hash(`sha512-${Buffer.from("cd".repeat(64), "hex").toString("base64")}`), changed],
      [hash(`sha512-${base64} sha512-AAAA`), changed],
      [hash(`sha512-AAAA sha512-${base64}`), changed],
      [hash(base64), changed],
      [hash("sha1-AAAA"), changed],
      [hash(""), changed],
      [
        { ok: false, message: "npm error code ENOTCACHED" },
        "the downloaded package could not be compared with the one that was checked: npm error code ENOTCACHED",
      ],
    ];
    for (const [answered, message] of refusals) {
      const refused = await orphan({ sha512, others, hash: answered });
      const what = JSON.stringify(answered);
      expect(refused, what).toMatchObject({
        exit: 1,
        installs: [],
        result: { stage: "installing", message },
      });
      expect(refused.lines.join(""), what).toContain(
        JSON.stringify({ failed: { stage: "installing", message } }),
      );
      expect(refused.daemonAsked(), what).toBe(false);
    }
  });

  it("does not download into a folder it cannot empty, and an update whose download cannot be removed is still good", async () => {
    const folder = "/home/.simlock/update-download";
    const stuckFrom = async (first: number) => {
      let removals = 0;
      const filesystem = new (class extends MemoryFilesystem {
        override async rm(path: string): Promise<void> {
          // why: the first removal of the worker's own folder is the one for what either role left.
          if (slashed(path) === folder && (removals += 1) >= first) throw denied(folder);
          await super.rm(path);
        }
      })();
      return orphan({ filesystem });
    };
    const message = `the download folder could not be emptied: ${denied(folder).message}`;
    expect(await stuckFrom(1)).toMatchObject({
      exit: 1,
      downloads: [],
      installs: [],
      result: { message },
    });
    expect(await stuckFrom(3)).toMatchObject({
      exit: 0,
      running: "0.4.0",
      errors: [`the download was not removed: ${denied(folder).message}\n`],
    });
  });

  it("does not put back a version that does not start once the user uninstalled simlock", async () => {
    const removed = await orphan({ runs: [false], uninstalledBeforeStart: true });
    expect(removed).toMatchObject({
      exit: 1,
      running: undefined,
      installs: ["simlock@0.4.0"],
      errors: ["update to 0.4.0 ended: simlock was uninstalled\n"],
      lockLeft: false,
    });
  });

  const RESULT = "/home/.simlock/update-result.json";
  const failedLine = (message: string) =>
    `${JSON.stringify({ failed: { stage: "installing", message } })}\n`;

  it("reports an install that failed and a lock it cannot take in the result file, and on the pipe alone when that file cannot be written", async () => {
    const lockMessage = `the update lock could not be taken: ${denied(LOCK).message}`;
    for (const { name, install, unwritable, message } of [
      { name: "lock", unwritable: [LOCK], message: lockMessage },
      { name: "lock and result", unwritable: [LOCK, RESULT], message: lockMessage },
      {
        name: "install and result",
        install: [{ ok: false as const, message: "npm error ENOSPC" }],
        unwritable: [RESULT],
        message: "npm error ENOSPC",
      },
    ]) {
      const filesystem = new (class extends MemoryFilesystem {
        override async writeFileExclusive(path: string, contents: string): Promise<void> {
          if (unwritable.includes(slashed(path))) throw denied(slashed(path));
          await super.writeFileExclusive(path, contents);
        }
        override async writeFileAtomic(path: string, contents: string): Promise<void> {
          if (unwritable.includes(slashed(path))) throw denied(slashed(path));
          await super.writeFileAtomic(path, contents);
        }
      })();
      const failed = await orphan({ filesystem, ...(install === undefined ? {} : { install }) });
      expect(failed, name).toMatchObject({
        exit: 1,
        running: undefined,
        errors: [`update to 0.4.0 failed: ${message}\n`],
        result: unwritable.includes(RESULT) ? undefined : { stage: "installing", message },
      });
      expect(failed.lines.at(-1), name).toBe(failedLine(message));
    }
  });

  it("a lock that cannot be released leaves a good update good, and one another updater holds by then stays", async () => {
    const stuck = await orphan({
      duringInstall: async (filesystem) => filesystem.defineFailure(LOCK, "EPERM"),
      filesystem: new (class extends MemoryFilesystem {
        override exists(path: string): Promise<boolean> {
          return slashed(path) === LOCK ? Promise.resolve(true) : super.exists(path);
        }
      })(),
    });
    expect(stuck).toMatchObject({ exit: 0, running: "0.4.0" });

    const other = JSON.stringify({ pid: 888, role: "worker", to: "0.5.0" });
    const filesystem = new MemoryFilesystem();
    const taken = await orphan({
      filesystem,
      duringInstall: (files) => files.writeFileAtomic(LOCK, other),
    });
    expect(taken.exit).toBe(0);
    expect(await filesystem.readFile(LOCK)).toBe(other);
  });

  it("yields to an updater that takes the lock at any moment of its own try", async () => {
    const other = JSON.stringify({ pid: 888, role: "worker", to: "0.3.9" });
    for (const moment of ["before the stale file goes", "before its own is made", "after"]) {
      class Raced extends MemoryFilesystem {
        #raced = false;
        async #race(now: string): Promise<void> {
          if (this.#raced || now !== moment) return;
          this.#raced = true;
          await super.writeFileAtomic(LOCK, other);
        }
        override async rename(from: string, to: string): Promise<void> {
          if (slashed(from) === LOCK) await this.#race("before the stale file goes");
          await super.rename(from, to);
        }
        override async rm(path: string): Promise<void> {
          if (slashed(path) === LOCK) await this.#race("before the stale file goes");
          await super.rm(path);
        }
        override async writeFileExclusive(path: string, contents: string): Promise<void> {
          await this.#race("before its own is made");
          await super.writeFileExclusive(path, contents);
          await this.#race("after");
        }
      }
      const filesystem = new Raced();
      const second = await orphan({
        filesystem,
        lock: { pid: 555, line: "/bin/zsh" },
        others: [{ pid: 888, line: UPDATER_LINE }],
      });
      expect(second, moment).toMatchObject({
        exit: 1,
        installs: [],
        errors: ["update to 0.4.0 failed: the update to 0.3.9 was running\n"],
      });
      expect(await filesystem.readFile(LOCK), moment).toBe(other);
    }
  });

  it("installs nothing while another updater of either role runs, waits for one about to end, and takes over from one that crashed", async () => {
    const own = { pid: HOME.ownPid, role: "gateway", to: "0.4.0" };
    const cases = [
      { name: "crashed", lock: { pid: 555 }, installs: true },
      { name: "its pid is another program", lock: { pid: 555, line: "/bin/zsh" }, installs: true },
      {
        name: "ends in a moment",
        lock: { pid: 555, line: UPDATER_LINE, endsAfterMs: 3_000 },
        others: [{ pid: PID, line: DAEMON_LINE }],
        installs: true,
      },
      {
        name: "ends in a moment, having replaced the daemon that asked",
        lock: { pid: 555, line: UPDATER_LINE, endsAfterMs: 3_000 },
        others: [{ pid: PID, line: DAEMON_LINE }],
        daemonEndsAfterMs: 3_000,
        installs: false,
      },
      {
        name: "still runs",
        lock: { pid: 555, line: UPDATER_LINE },
        others: [{ pid: PID, line: DAEMON_LINE }],
        installs: false,
      },
      {
        name: "ends just before the limit",
        lock: { pid: 555, line: UPDATER_LINE, endsAfterMs: 9_800 },
        others: [{ pid: PID, line: DAEMON_LINE }],
        installs: true,
      },
    ];
    for (const { name, lock, others, daemonEndsAfterMs, installs } of cases) {
      const daemonGone = daemonEndsAfterMs !== undefined;
      const reason = `the update to 0.3.9 ${daemonGone ? "was" : "is still"} running`;
      const second = await orphan({
        role: "gateway",
        lock: daemonEndsAfterMs === undefined ? lock : { ...lock, daemonEndsAfterMs },
        others: others ?? [],
      });
      expect(second, name).toMatchObject(
        installs
          ? { exit: 0, installs: ["simlock@0.4.0"], lockDuringInstall: [own], lockLeft: false }
          : {
              exit: 1,
              installs: [],
              errors: [`update to 0.4.0 failed: ${reason}\n`],
              // why: with its daemon gone only the file can tell the user.
              result: daemonGone
                ? expect.objectContaining({ stage: "installing", to: "0.4.0", message: reason })
                : undefined,
              lockLeft: true,
            },
      );
    }
  });
});

describe("runUpdater in restart mode", () => {
  const restart = async (spec: {
    readonly role: DaemonRole;
    readonly oldDaemonStaysUp?: boolean;
    readonly running?: { health: string; version: string } | undefined;
    readonly start?: { code: number; stderr: string };
    readonly hangs?: boolean;
    readonly stopFails?: "still running" | "already stopped" | "stopping" | "replaced";
    /** why: the restart after this one may begin before this one has ended. */
    readonly nextRestart?: number;
  }) => {
    const clock = new FakeClock(EPOCH);
    const filesystem = new MemoryFilesystem();
    const dataDirectory = spec.role === "gateway" ? "/home/.simlock/gateway" : "/home/.simlock";
    await filesystem.mkdirp(dataDirectory);
    await filesystem.mkdirp(PACKAGE_ROOT);
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db`, "original");
    const npm = new StopRecordingNpm();
    const probe = new FakeProbe(spec.oldDaemonStaysUp);
    const supervisor = new OldDaemonSupervisor(probe);
    supervisor.answerCommandLine(HOME.ownPid, UPDATER_LINE);
    supervisor.markAlive(HOME.ownPid);
    const readRecord = () => readRestart({ dataDirectory, filesystem, supervisor });
    let recordAtStop: unknown;
    probe.onStop = async () => {
      recordAtStop = await readRecord();
      if (spec.stopFails === "already stopped") probe.drain?.();
      if (spec.stopFails === "stopping") clock.setTimer(5_000, () => probe.drain?.());
      if (spec.stopFails === "replaced") {
        supervisor.markDead(PID);
        probe.newDaemon = { health: "running", version: "0.9.9" };
      }
      if (spec.stopFails !== undefined) throw new Error("no admin.token");
    };
    probe.drain = () => {
      probe.oldDaemonListening = false;
      supervisor.markDead(PID);
    };
    const processes = new ScriptedProcessRunner([
      {
        match: {
          command: process.execPath,
          args: started(...(spec.role === "gateway" ? ["--gateway"] : [])),
        },
        result: { stdout: "", ...(spec.start ?? { code: 0, stderr: "" }) },
        ...(spec.hangs === true ? { hangs: true } : {}),
        onSpawn: () => {
          if (spec.nextRestart !== undefined) {
            supervisor.markAlive(spec.nextRestart);
            supervisor.answerCommandLine(spec.nextRestart, UPDATER_LINE);
            void filesystem.writeFileAtomic(
              `${dataDirectory}/restart.json`,
              JSON.stringify({ pid: spec.nextRestart }),
            );
          }
          probe.newDaemon =
            "running" in spec ? spec.running : { health: "running", version: "0.9.9" };
        },
      },
    ]);
    const lines: string[] = [];
    const errors: string[] = [];
    const exit = await settle(
      runUpdater({
        restart: true,
        role: spec.role,
        pid: PID,
        npm,
        probe,
        processes,
        supervisor,
        filesystem,
        clock,
        packageRoot: PACKAGE_ROOT,
        ...HOME,
        dataDirectory,
        stdout: { write: (chunk) => lines.push(chunk), on: () => undefined },
        stderr: { write: (chunk) => errors.push(chunk) },
      }).catch(() => 1),
      clock,
    );
    return {
      exit,
      recordAtStop,
      record: await readRecord(),
      stdout: lines,
      stderr: errors,
      installs: npm.calls.filter((call) => call.method === "install").length,
      stops: probe.stops,
      starts: processes.calls.map((call) => call.args),
      signals: supervisor.signals.map((sent) => `${sent.pid}:${sent.signal}`),
      waitedMs: clock.now() - EPOCH,
      backup: await filesystem.exists(`${dataDirectory}/update-backup`),
      resultFile: await filesystem.exists(`${dataDirectory}/update-result.json`),
    };
  };

  it("stops the daemon and starts it again at any version with no install, backup or result file, and kills the old pid still alive after 10 minutes", async () => {
    const worker = await restart({ role: "worker" });
    const gateway = await restart({ role: "gateway" });
    const stuck = await restart({ role: "worker", oldDaemonStaysUp: true });

    const unchanged = {
      exit: 0,
      stdout: [],
      stderr: [],
      installs: 0,
      stops: 1,
      backup: false,
      resultFile: false,
      recordAtStop: { pid: HOME.ownPid, live: true },
      record: undefined,
    };
    expect([worker, gateway, stuck]).toEqual([
      {
        ...unchanged,
        starts: [started()],
        signals: [],
        waitedMs: expect.any(Number),
      },
      {
        ...unchanged,
        starts: [started("--gateway")],
        signals: [],
        waitedMs: expect.any(Number),
      },
      {
        ...unchanged,
        starts: [started()],
        signals: [`${PID}:SIGKILL`],
        waitedMs: expect.any(Number),
      },
    ]);
    expect(stuck.waitedMs).toBeGreaterThanOrEqual(600_000);
  });

  it("a restart that fails leaves its reason for the command that waits, a failed start as the first line of its error's message", async () => {
    const notice = '{"notice":"admin credential unavailable"}';
    const error = '{"error":{"code":"DAEMON_STARTUP_FAILED","message":"port 4701 is taken"}}';
    const start = { code: 1, stderr: `${notice}\n${error}\n` };
    const timedOut = {
      code: 1,
      stderr: JSON.stringify({ error: { message: "Timed out\ndaemon.log since the start:\n{}" } }),
    };
    const unloadable = { code: 1, stderr: "node:internal/modules:1\n    ^\n\nError: no zod\n" };
    for (const [spec, failed] of [
      [{ start }, "daemon start: port 4701 is taken"],
      [{ start: timedOut }, "daemon start: Timed out"],
      [{ start: unloadable }, "daemon start: node:internal/modules:1 ^ Error: no zod"],
      [{ stopFails: "still running" }, "no admin.token"],
    ] as const) {
      expect(await restart({ role: "worker", ...spec })).toMatchObject({
        exit: 1,
        record: { pid: HOME.ownPid, live: false, failed },
      });
    }
  });

  it("a restart whose daemon another command stopped first starts none and says so, also while that daemon still stops, and succeeds when another daemon runs by then", async () => {
    for (const stopFails of ["already stopped", "stopping"] as const) {
      expect(await restart({ role: "worker", stopFails }), stopFails).toMatchObject({
        exit: 1,
        starts: [],
        record: { pid: HOME.ownPid, live: false, failed: "the daemon was stopped meanwhile" },
      });
    }
    expect(await restart({ role: "worker", stopFails: "replaced" })).toMatchObject({
      exit: 0,
      starts: [],
      record: undefined,
    });
  });

  it("a restart that ends, well or not, leaves the record of the one that began meanwhile", async () => {
    for (const start of [
      { code: 0, stderr: "" },
      { code: 1, stderr: "port 4701 is taken" },
    ]) {
      expect(await restart({ role: "worker", start, nextRestart: 888 })).toMatchObject({
        exit: start.code,
        record: { pid: 888, live: true },
      });
    }
  });

  it("a helper that crashed is not a live restart, and one that ends while it is looked at is read as it ended", async () => {
    const dataDirectory = "/home/.simlock";
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dataDirectory);
    const path = join(dataDirectory, "restart.json");
    const supervisor = new FakeProcessSupervisor([7]);
    supervisor.answerCommandLine(7, UPDATER_LINE);
    const read = () => readRestart({ dataDirectory, filesystem, supervisor });
    await filesystem.writeFileAtomic(path, '{"pid":7}');
    expect(await read()).toEqual({ pid: 7, live: true });

    supervisor.answerCommandLine(7, "/usr/bin/vim");
    expect(await read()).toEqual({ pid: 7, live: false });

    const ending = {
      isAlive: () => false,
      commandLine: async () => undefined,
    };
    const readFile = filesystem.readFile.bind(filesystem);
    let reads = 0;
    filesystem.readFile = async (file: string) => {
      const contents = await readFile(file);
      reads += 1;
      if (reads === 1) await filesystem.writeFileAtomic(path, '{"pid":7,"failed":"taken"}');
      return contents;
    };
    expect(await readRestart({ dataDirectory, filesystem, supervisor: ending })).toEqual({
      pid: 7,
      live: false,
      failed: "taken",
    });
  });

  it("a restart that replaces the record of an earlier one while it is read is live, whether the earlier one failed or ended", async () => {
    const dataDirectory = "/home/.simlock";
    const path = join(dataDirectory, "restart.json");
    for (const [earlier, first] of [
      ['{"pid":6,"failed":"taken"}', { pid: 6, live: false, failed: "taken" }],
      ['{"pid":6}', { pid: 7, live: true }],
    ] as const) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(dataDirectory);
      await filesystem.writeFileAtomic(path, earlier);
      const supervisor = new FakeProcessSupervisor([7]);
      supervisor.answerCommandLine(7, UPDATER_LINE);
      const readFile = filesystem.readFile.bind(filesystem);
      filesystem.readFile = async (file: string) => {
        const contents = await readFile(file);
        await filesystem.writeFileAtomic(path, '{"pid":7}');
        return contents;
      };
      const read = () => readRestart({ dataDirectory, filesystem, supervisor });
      expect(await read(), earlier).toEqual(first);
      expect(await read(), earlier).toEqual({ pid: 7, live: true });
    }
  });

  it("a start that fails ends with one stderr line and exit 1, and reinstalls nothing", async () => {
    const outcomes = [];
    for (const [name, spec] of [
      ["daemon start exits non-zero", { start: { code: 1, stderr: "port 4701 is taken\n" } }],
      ["daemon start never exits", { hangs: true }],
      ["the daemon never answers", { running: undefined }],
      ["the daemon health failed", { running: { health: "failed", version: "0.9.9" } }],
    ] as const) {
      const result = await restart({ role: "worker", ...spec });
      outcomes.push({
        name,
        exit: result.exit,
        stderr: result.stderr,
        stdout: result.stdout,
        installs: result.installs,
        resultFile: result.resultFile,
        backup: result.backup,
      });
    }

    const none = { exit: 1, stdout: [], installs: 0, resultFile: false, backup: false };
    expect(outcomes).toEqual([
      {
        name: "daemon start exits non-zero",
        ...none,
        stderr: ["restart failed: daemon start: port 4701 is taken\n"],
      },
      {
        name: "daemon start never exits",
        ...none,
        stderr: ["restart failed: daemon start: did not exit within 2 minutes\n"],
      },
      {
        name: "the daemon never answers",
        ...none,
        stderr: ["restart failed: did not answer within 2 minutes\n"],
      },
      {
        name: "the daemon health failed",
        ...none,
        stderr: ["restart failed: health failed\n"],
      },
    ]);
  });
});

describe("runUpdater when the socket or the old pid is another's by now", () => {
  const dataDirectory = "/home/.simlock";
  type Daemon = { health: string; version: string };

  const race = async (spec: {
    readonly update?: true;
    /** why: the daemon a command started once the old one was gone. */
    readonly raced?: Daemon;
    readonly racedEndsAfterMs?: number;
    readonly racedRunsAfterMs?: number;
    /** why: how long the old daemon settles after `daemon.stop`; "until killed" is one a service manager then restarts as `raced`. */
    readonly oldExits?: number | "until killed";
    /** why: what the pid's command line reads at the start and at the stop limit, for an old daemon that never exits. */
    readonly stuck?: readonly [string | undefined, string | undefined];
  }) => {
    const clock = new FakeClock(EPOCH);
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dataDirectory);
    await filesystem.mkdirp(PACKAGE_ROOT);
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db`, "original");
    await filesystem.writeFileAtomic(`${dataDirectory}/state.db-wal`, "original wal");
    await filesystem.writeFileAtomic(`${dataDirectory}/history.db`, "original history");
    // why: what an earlier failed rollback left; it holds no history.db, which a restore would delete.
    await filesystem.mkdirp(`${dataDirectory}/update-backup`);
    await filesystem.writeFileAtomic(`${dataDirectory}/update-backup/state.db`, "stale");
    const supervisor = new (class extends FakeProcessSupervisor {
      override signal(pid: number, signal: NodeJS.Signals): void {
        super.signal(pid, signal);
        oldExits();
      }
    })([PID]);
    supervisor.answerCommandLine(PID, ...(spec.stuck ?? [DAEMON_LINE]));
    let holder: Daemon | "old" | undefined = "old";
    const stopped: string[] = [];
    const oldExits = () => {
      supervisor.markDead(PID);
      holder = spec.raced;
      if (spec.racedEndsAfterMs !== undefined) {
        clock.setTimer(spec.racedEndsAfterMs, () => (holder = undefined));
      }
      if (spec.racedRunsAfterMs !== undefined) {
        clock.setTimer(spec.racedRunsAfterMs, () => {
          holder = { health: "running", version: "0.4.0" };
        });
      }
    };
    const probe: DaemonProbe = {
      stop: async () => {
        if (holder === "old") {
          if (spec.oldExits === "until killed") return;
          if (spec.oldExits !== undefined) clock.setTimer(spec.oldExits, oldExits);
          else if (spec.stuck === undefined) oldExits();
          // why: a pid another program has now says nothing about the socket, which the old daemon freed.
          else if (spec.stuck[1] !== undefined) holder = undefined;
        } else if (holder !== undefined) {
          stopped.push(holder.version);
          holder = undefined;
        }
      },
      listening: async () => holder !== undefined,
      state: async () => (holder === "old" ? undefined : holder),
    };
    const processes = new ScriptedProcessRunner([
      {
        match: { command: process.execPath, args: started() },
        result: { code: 0, stdout: "", stderr: "" },
        onSpawn: () => {
          const installs = npm.calls.filter((call) => call.method === "install").length;
          holder = { health: "running", version: installs === 2 ? "0.3.0" : "0.4.0" };
        },
      },
    ]);
    const npm = new FakeNpmCli();
    const errors: string[] = [];
    const exit = await settle(
      runUpdater({
        ...(spec.update === true ? { from: "0.3.0", to: "0.4.0" } : { restart: true as const }),
        role: "worker",
        pid: PID,
        npm,
        probe,
        processes,
        supervisor,
        filesystem,
        clock,
        packageRoot: PACKAGE_ROOT,
        ...HOME,
        dataDirectory,
        stdout: { write: () => undefined, on: () => undefined },
        stderr: { write: (chunk) => errors.push(chunk) },
      }),
      clock,
    );
    return {
      exit,
      errors,
      starts: processes.calls.length,
      stopped,
      installs: npm.calls.filter((call) => call.method === "install").length,
      signals: supervisor.signals.length,
      waitedMs: clock.now() - EPOCH,
      databases: Object.fromEntries(
        await Promise.all(
          DATABASE_NAMES.map(async (name) => [
            name,
            await filesystem.readFile(`${dataDirectory}/${name}`).catch(() => undefined),
          ]),
        ),
      ) as Record<string, string | undefined>,
      resultFile: await filesystem.exists(`${dataDirectory}/update-result.json`),
    };
  };

  const untouched = {
    "state.db": "original",
    "state.db-wal": "original wal",
    "state.db-shm": undefined,
    "history.db": "original history",
    "history.db-wal": undefined,
    "history.db-shm": undefined,
  };

  it("a restart ends with no start once the old daemon is gone and another one answers, even while that one is starting, and starts one when that one failed and went away", async () => {
    for (const health of ["running", "starting"]) {
      const left = await race({ raced: { health, version: "0.3.0" } });
      expect(left).toMatchObject({ exit: 0, errors: [], starts: 0, stopped: [] });
      expect(left.waitedMs).toBeLessThan(30_000);
    }
    const failed = await race({
      raced: { health: "failed", version: "0.3.0" },
      racedEndsAfterMs: 3_000,
    });
    expect(failed).toMatchObject({ exit: 0, errors: [], starts: 1 });
  });

  it("an update keeps a running daemon of the new version another command started, and stops and replaces one of the old version", async () => {
    const kept = await race({ update: true, raced: { health: "running", version: "0.4.0" } });
    const replaced = await race({ update: true, raced: { health: "running", version: "0.3.0" } });

    expect(kept).toMatchObject({ exit: 0, installs: 1, starts: 0, stopped: [] });
    expect(replaced).toMatchObject({ exit: 0, installs: 1, starts: 1, stopped: ["0.3.0"] });
  });

  it("an update gives a daemon of the new version it did not start 2 minutes to run from when it first answers, whether the old daemon exited just before the stop limit or was killed and its service restarted it", async () => {
    for (const oldExits of [590_000, "until killed"] as const) {
      const raced = { health: "starting", version: "0.4.0" };
      const kept = await race({ update: true, oldExits, raced, racedRunsAfterMs: 45_000 });
      expect(kept).toMatchObject({
        exit: 0,
        errors: [],
        installs: 1,
        starts: 0,
        stopped: [],
        signals: oldExits === "until killed" ? 1 : 0,
        resultFile: false,
      });
    }
  });

  it("a daemon of the new version that never runs is rolled back within those 2 minutes, and with no copy taken the live databases stay as they are, not replaced by a copy an earlier rollback left", async () => {
    const raced = { health: "starting", version: "0.4.0" };
    for (const [oldExits, limitMs] of [
      [0, 150_000],
      ["until killed", 750_000],
    ] as const) {
      const result = await race({ update: true, oldExits, raced });
      expect(result).toMatchObject({
        exit: 1,
        errors: [],
        installs: 2,
        starts: 1,
        stopped: ["0.4.0"],
        resultFile: true,
        databases: untouched,
      });
      expect(result.waitedMs).toBeLessThan(limitMs);
    }
  });

  it("a pid that is another program after 10 minutes is not killed and counts as gone, so the restart and the update go on", async () => {
    for (const mode of [{}, { update: true }] as const) {
      const result = await race({ ...mode, stuck: [DAEMON_LINE, "/usr/bin/vim notes.txt"] });
      expect(result).toMatchObject({ exit: 0, errors: [], starts: 1, signals: 0 });
    }
  });

  it("a pid whose command line cannot be read is not killed: the restart reports it and starts nothing, and the update rolls back and leaves the databases alone", async () => {
    const restarted = await race({ stuck: [DAEMON_LINE, undefined] });
    expect(restarted).toMatchObject({
      exit: 1,
      errors: [`restart failed: the old daemon (pid ${PID}) did not stop\n`],
      starts: 0,
      signals: 0,
    });

    const updated = await race({ update: true, stuck: [DAEMON_LINE, undefined] });
    expect(updated).toMatchObject({
      exit: 1,
      installs: 2,
      starts: 0,
      signals: 0,
      databases: untouched,
      resultFile: true,
    });
  });
});

describe("createDaemonProbe", () => {
  const dataDirectory = "/home/.simlock";
  const endpoint = resolveDaemonSocketPath(dataDirectory);
  const setup = async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(dataDirectory);
    await filesystem.mkdirp(PACKAGE_ROOT);
    await filesystem.writeFileAtomic(`${dataDirectory}/admin.token`, "token\n");
    // why: the endpoint is a named pipe on Windows, which leaves no file behind.
    if (process.platform !== "win32") await filesystem.writeFileAtomic(endpoint, "");
    const ipc = new MemoryIpcTransport();
    return { ipc, probe: createDaemonProbe({ dataDirectory, filesystem, ipc }) };
  };

  it("a socket file with nothing behind it is not listening and does not answer", async () => {
    const { probe } = await setup();

    expect(await probe.listening()).toBe(false);
    expect(await probe.state()).toBeUndefined();
  });

  it("a stopping daemon that accepts and closes connections is still listening, though it no longer answers", async () => {
    const { ipc, probe } = await setup();
    const listener = await ipc.listen(endpoint, (connection) => {
      void connection.close();
    });

    expect(await probe.listening()).toBe(true);
    expect(await probe.state()).toBeUndefined();

    await listener.close();
    expect(await probe.listening()).toBe(false);
  });
});

describe("checkInstall", () => {
  const trees: string[] = [];

  afterEach(async () => {
    await Promise.all(trees.splice(0).map((tree) => rm(tree, { recursive: true, force: true })));
  });

  it.each([
    { name: "npm global", layout: "npm", globalRoot: "ok", ok: true },
    { name: "pnpm global", layout: "pnpm", globalRoot: "ok", ok: false },
    { name: "source checkout", layout: "checkout", globalRoot: "ok", ok: false },
    { name: "another copy under npm's root", layout: "stale", globalRoot: "ok", ok: false },
    { name: "npm root -g failing", layout: "npm", globalRoot: "fails", ok: false },
  ] as const)("tells npm installs from others: $name", async ({ layout, globalRoot, ok }) => {
    const tree = await realpath(await mkdtemp(join(tmpdir(), "simlock-install-")));
    trees.push(tree);
    const npmModules = join(tree, "npm", "lib", "node_modules");
    await mkdir(join(npmModules, "simlock"), { recursive: true });
    const real = {
      npm: join(npmModules, "simlock"),
      pnpm: join(tree, "pnpm", "store", "simlock"),
      checkout: join(tree, "checkout"),
      stale: join(tree, "stale", "simlock"),
    }[layout];
    await mkdir(real, { recursive: true });
    // why: pnpm and a checkout run from a folder outside npm's global root, which then holds no simlock.
    if (layout === "pnpm" || layout === "checkout")
      await rm(join(npmModules, "simlock"), { recursive: true });
    const packageRoot = join(tree, "running");
    await symlink(real, packageRoot);
    const npm = new FakeNpmCli({
      globalRoot: [
        globalRoot === "ok"
          ? { ok: true, output: `${npmModules}\n` }
          : { ok: false, message: "npm: command not found" },
      ],
    });

    const result = await checkInstall({ npm, filesystem: new NodeFilesystem(), packageRoot });

    expect(result).toEqual(ok ? { ok: true } : { ok: false, foundPath: real });
  });
});

describe("parseUpdaterArgs", () => {
  it.each([
    {
      name: "a worker's update",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--pid", "4242"],
      parsed: { from: "0.3.0", to: "0.4.0", pid: 4242, role: "worker" },
    },
    {
      name: "a gateway's update",
      argv: ["--from", "0.3.0", "--to", "0.4.0-rc.1", "--pid", "7", "--gateway"],
      parsed: { from: "0.3.0", to: "0.4.0-rc.1", pid: 7, role: "gateway" },
    },
    {
      name: "an update with the hash that was signed",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--sha512", "0a".repeat(64), "--pid", "7"],
      parsed: { from: "0.3.0", to: "0.4.0", sha512: "0a".repeat(64), pid: 7, role: "worker" },
    },
    {
      name: "a hash that is cut short",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--sha512", "0a".repeat(63), "--pid", "7"],
      parsed: undefined,
    },
    {
      name: "a hash that is empty",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--sha512", "", "--pid", "7"],
      parsed: undefined,
    },
    {
      name: "a restart with --sha512",
      argv: ["--restart", "--pid", "7", "--sha512", "0a".repeat(64)],
      parsed: undefined,
    },
    {
      name: "a gateway's update with its worker",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--pid", "7", "--gateway", "--with-worker"],
      parsed: { from: "0.3.0", to: "0.4.0", pid: 7, role: "gateway", withWorker: true },
    },
    {
      name: "--with-worker on a worker's update",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--pid", "7", "--with-worker"],
      parsed: undefined,
    },
    {
      name: "--with-worker on a gateway's restart",
      argv: ["--restart", "--pid", "7", "--gateway", "--with-worker"],
      parsed: undefined,
    },
    { name: "a missing --to", argv: ["--from", "0.3.0", "--pid", "7"], parsed: undefined },
    {
      name: "a pid that is not a positive integer",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--pid", "0"],
      parsed: undefined,
    },
    {
      name: "a version past 64 characters",
      argv: ["--from", "0.3.0", "--to", "1".repeat(65), "--pid", "7"],
      parsed: undefined,
    },
    {
      name: "a version of exactly 64 characters",
      argv: ["--from", "0.3.0", "--to", "1".repeat(64), "--pid", "7"],
      parsed: { from: "0.3.0", to: "1".repeat(64), pid: 7, role: "worker" },
    },
    {
      name: "a worker's restart",
      argv: ["--restart", "--pid", "4242"],
      parsed: { restart: true, pid: 4242, role: "worker" },
    },
    {
      name: "a gateway's restart",
      argv: ["--restart", "--pid", "7", "--gateway"],
      parsed: { restart: true, pid: 7, role: "gateway" },
    },
    {
      name: "a restart with --from",
      argv: ["--restart", "--from", "0.3.0", "--pid", "7"],
      parsed: undefined,
    },
    {
      name: "a restart with --to",
      argv: ["--restart", "--to", "0.4.0", "--pid", "7"],
      parsed: undefined,
    },
    { name: "a restart with no pid", argv: ["--restart"], parsed: undefined },
    {
      name: "an argument it does not know",
      argv: ["--from", "0.3.0", "--to", "0.4.0", "--pid", "7", "--force"],
      parsed: undefined,
    },
  ])(
    "reads the arguments a daemon gives the updater and refuses the rest: $name",
    ({ argv, parsed }) => {
      if (parsed === undefined) {
        expect(() => parseUpdaterArgs(argv)).toThrow("bad updater arguments");
      } else {
        expect(parseUpdaterArgs(argv)).toEqual(parsed);
      }
    },
  );
});
