import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { FakeProcessSupervisor } from "../../ports/supervision/index.js";
import { FakeTcpProbe } from "../../ports/tcp/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { AdbServerSupervisor, AdbServerUnavailableError } from "./adb-server.js";

const adb = "/android-sdk/platform-tools/adb";
const home = "/home/simlock/.simlock";
const recordPath = `${home}/adb-server.json`;
const logPath = `${home}/logs/adb-server.log`;
const port = 5038;
const recordedPid = 4242;

describe("AdbServerSupervisor.start", () => {
  it("adopts the server a previous daemon left listening on its own recorded pid", async () => {
    const harness = await start({
      listening: true,
      livePids: [recordedPid],
      record: { pid: recordedPid, port, startedAt: 17 },
    });

    await harness.started;

    expect(harness.runner.calls).toEqual([]);
    expect(harness.supervisor.signals).toEqual([]);
    // why: Untouched: the record describes the adopted server, not the daemon that adopted it.
    await expect(harness.filesystem.readFile(recordPath)).resolves.toContain('"startedAt":17');
  });

  it("refuses a port whose recorded server is dead even though something answers there", async () => {
    // why: The listener cannot be Simlock's -- the pid that would prove it is gone -- so this is
    // somebody else's adb server, and attaching to it is what failing closed prevents.
    const harness = await start({
      listening: true,
      record: { pid: recordedPid, port, startedAt: 1 },
    });

    await expect(harness.started).rejects.toMatchObject({ reason: "occupied" });
  });

  it.each([
    ["the shared adb server's port", 5037],
    ["a privileged port", 80],
    ["a port outside the addressable range", 70_000],
    ["a port that is not a whole number", 5038.5],
  ])("refuses %s before probing it", async (_case, configured) => {
    const probe = new FakeTcpProbe();
    const isListening = vi.spyOn(probe, "isListening");
    const harness = await start({ port: configured, probe });

    await expect(harness.started).rejects.toMatchObject({
      port: configured,
      reason: "invalid-port",
    });
    // why: A probe answers `false` for a port nothing could listen on, which would read as
    // "free" and hand an impossible port to a spawn that cannot work.
    expect(isListening).not.toHaveBeenCalled();
  });

  it("starts a scoped, foregrounded server and records the pid that is the server", async () => {
    const harness = await start({ expectations: [serverSpawn()], spawnStartsListening: true });

    await harness.started;

    expect(harness.runner.calls).toEqual([
      {
        args: ["-P", "5038", "nodaemon", "server"],
        command: adb,
        options: {
          env: {
            ADB_EMU: "0",
            ADB_LOCAL_TRANSPORT_MAX_PORT: "5683",
            ADB_MDNS: "0",
            ADB_REJECT_KILL_SERVER: "1",
            ADB_USB: "0",
            ANDROID_ADB_SERVER_PORT: "5038",
            ANDROID_HOME: "/android-sdk",
            PATH: "/usr/bin",
          },
          outlivesCaller: true,
          stdio: { file: logPath },
        },
      },
    ]);
    await expect(harness.filesystem.readFile(recordPath)).resolves.toContain('"pid": 1');
  });

  it("hands the server a 0600 log file at <home>/logs/adb-server.log, truncated on each start", async () => {
    const harness = await start({
      expectations: [serverSpawn()],
      spawnStartsListening: true,
      staleLog: "trace of the previous server\n",
    });

    await harness.started;

    expect(harness.runner.calls[0]?.options.stdio).toEqual({ file: logPath });
    await expect(harness.filesystem.readFile(logPath)).resolves.toBe("");
    await expect(harness.filesystem.stat(logPath)).resolves.toMatchObject({ mode: 0o600 });
  });

  it("kills the child and refuses when the server it started never listens", async () => {
    const harness = await start({ expectations: [serverSpawn()] });

    await expect(advancing(harness.clock, harness.started)).rejects.toMatchObject({
      reason: "start-failed",
    });
    expect(harness.kills).toEqual(["SIGKILL"]);
    await expect(harness.filesystem.exists(recordPath)).resolves.toBe(false);
  });

  it.each([
    ["macOS or Linux", ownServerCommand],
    [
      "Windows, the path as Simlock builds it",
      String.raw`C:\Users\Zoë Smith\AppData\Local/Android/Sdk/platform-tools/adb.exe -P 5038 nodaemon server`,
    ],
    [
      "Windows, a path of backslashes only",
      String.raw`C:\Android\Sdk\platform-tools\adb.exe -P 5038 nodaemon server`,
    ],
  ])(
    "reaps a recorded adb process that is alive but serving nothing, then starts its own, on %s",
    async (_case, commandLine) => {
      const harness = await start({
        commandLines: [[recordedPid, [commandLine]]],
        expectations: [serverSpawn()],
        livePids: [recordedPid],
        record: { pid: recordedPid, port, startedAt: 1 },
        spawnStartsListening: true,
      });
      harness.supervisor.onSignal = (pid) => harness.supervisor.markDead(pid);

      await harness.started;

      expect(harness.supervisor.signals).toEqual([{ pid: recordedPid, signal: "SIGTERM" }]);
      // why: on Windows the recorded pid is the conhost wrapper's; its adb must end with it.
      expect(harness.supervisor.treeSignals).toEqual([recordedPid]);
      expect(harness.runner.calls.map((call) => call.command)).toEqual([adb]);
    },
  );

  it("escalates to SIGKILL when a recorded server ignores SIGTERM", async () => {
    const harness = await start({
      commandLines: [[recordedPid, [ownServerCommand, ownServerCommand]]],
      expectations: [serverSpawn()],
      livePids: [recordedPid],
      record: { pid: recordedPid, port, startedAt: 1 },
      spawnStartsListening: true,
    });
    // why: Dies only on the second signal, which is the case the escalation exists for.
    harness.supervisor.onSignal = (pid, signal) => {
      if (signal === "SIGKILL") harness.supervisor.markDead(pid);
    };

    await advancing(harness.clock, harness.started);

    expect(harness.supervisor.signals).toEqual([
      { pid: recordedPid, signal: "SIGTERM" },
      { pid: recordedPid, signal: "SIGKILL" },
    ]);
  });

  it.each([["/usr/bin/vim /etc/hosts"], [String.raw`C:\tools\notadb.exe -P 5038 nodaemon server`]])(
    "never signals a recorded pid that is no longer an adb process: %s",
    async (commandLine) => {
      // why: the recycled-pid case: the number is alive, but it belongs to a stranger now, and a
      // record is not a licence to kill whatever answers to its pid.
      const harness = await start({
        commandLines: [[recordedPid, [commandLine]]],
        expectations: [serverSpawn()],
        livePids: [recordedPid],
        record: { pid: recordedPid, port, startedAt: 1 },
        spawnStartsListening: true,
      });

      await harness.started;

      expect(harness.supervisor.signals).toEqual([]);
      expect(harness.supervisor.commandLineReads).toEqual([recordedPid]);
    },
  );

  it.each([
    ["is unreadable", undefined],
    ["is not JSON", "not json"],
    ["carries no usable pid", JSON.stringify({ pid: 0, port, startedAt: 1 })],
    ["names another port", JSON.stringify({ pid: recordedPid, port: 5999, startedAt: 1 })],
  ])("treats a record that %s as no server at all", async (_case, contents) => {
    const harness = await start({
      expectations: [serverSpawn()],
      livePids: [recordedPid],
      ...(contents === undefined ? {} : { rawRecord: contents }),
      spawnStartsListening: true,
    });

    await harness.started;

    expect(harness.supervisor.signals).toEqual([]);
    expect(harness.supervisor.commandLineReads).toEqual([]);
    expect(harness.runner.calls).toHaveLength(1);
  });

  it("never signals another adb server that inherited the recorded pid", async () => {
    // why: The dangerous half of the recycled-pid case: the machine's shared adb server is
    // exactly the population a recycled pid most often lands in, and `adb` alone is not
    // evidence of ownership -- `-P <our port>` and `nodaemon` are.
    const harness = await start({
      commandLines: [[recordedPid, ["/usr/local/bin/adb -P 5037 fork-server server"]]],
      expectations: [serverSpawn()],
      livePids: [recordedPid],
      record: { pid: recordedPid, port, startedAt: 1 },
      spawnStartsListening: true,
    });

    await harness.started;

    expect(harness.supervisor.signals).toEqual([]);
  });

  it("records the pid before waiting for the port, so a crash in that window is recoverable", async () => {
    const harness = await start({ expectations: [serverSpawn()] });

    // why: Still waiting for the port here: a daemon that died now would otherwise leave a
    // listening server with no record, which the next start can only report as `occupied`.
    await vi.waitFor(async () => {
      expect(await harness.filesystem.exists(recordPath)).toBe(true);
    });

    await expect(advancing(harness.clock, harness.started)).rejects.toMatchObject({
      reason: "start-failed",
    });
  });

  it("releases the daemon's hold on the server it starts", async () => {
    // why: `adb nodaemon server` never exits, so a referenced child keeps the event loop alive
    // and a daemon that has decided to stop simply never does.
    const harness = await start({ expectations: [serverSpawn()], spawnStartsListening: true });

    await harness.started;

    expect(harness.unrefs).toEqual([1]);
  });

  it("kills the server it started and refuses the platform when the record cannot be written", async () => {
    const harness = await start({
      expectations: [serverSpawn()],
      failRecordWrite: true,
      spawnStartsListening: true,
    });

    // why: Typed, not a raw disk error: an untyped throw escapes the platform-scoped catch in
    // discovery and takes the daemon -- iOS included -- down with Android.
    await expect(advancing(harness.clock, harness.started)).rejects.toMatchObject({
      name: "AdbServerUnavailableError",
      reason: "start-failed",
    });
    // why: A server nothing recorded is a server nothing can ever reap.
    expect(harness.kills).toEqual(["SIGKILL"]);
  });

  it("refuses the platform, spawning nothing, when the adb server's log cannot be prepared", async () => {
    const harness = await start({ expectations: [], failLogWrite: true });

    // why: typed, not a raw disk error: an untyped throw escapes the platform-scoped catch in
    // discovery and takes the daemon -- iOS included -- down with Android.
    await expect(harness.started).rejects.toMatchObject({
      name: "AdbServerUnavailableError",
      reason: "start-failed",
      message: expect.stringContaining(logPath),
    });
    expect(harness.runner.calls).toEqual([]);
  });

  it("refuses when the port is served by something other than the child it spawned", async () => {
    // why: Two daemons cold-start on one port, both probe it free, both spawn. This is the loser:
    // its adb printed "cannot bind" and exited, and a bare loopback probe cannot tell the
    // winner's server from its own.
    const harness = await start({ expectations: [serverSpawn()], spawnDies: true });

    await expect(advancing(harness.clock, harness.started)).rejects.toMatchObject({
      reason: "start-failed",
    });
    // why: Writing one here would name a dead pid over the winner's record, and the next start
    // would then find a listening port with a dead record and refuse Android outright.
    await expect(harness.filesystem.exists(recordPath)).resolves.toBe(false);
  });

  it("reports how to recover from an occupied port, the one state nothing automatic can fix", async () => {
    const harness = await start({ listening: true });

    await expect(harness.started).rejects.toThrow(/lsof -nP -iTCP:5038/);
    await expect(harness.started).rejects.toThrow(/drivers\.android\.adbServerPort/);
  });
});

describe("AdbServerSupervisor.stop", () => {
  it("stops the server it started by pid and drops the record", async () => {
    const harness = await start({
      commandLines: [[1, [ownServerCommand]]],
      expectations: [serverSpawn()],
      spawnStartsListening: true,
    });
    await harness.started;
    // why: The spawned server is the pid the record now names, and only a live one can be stopped.
    harness.supervisor.markAlive(1);
    harness.supervisor.onSignal = (pid) => harness.supervisor.markDead(pid);

    await harness.adbServer.stop();

    expect(harness.supervisor.signals).toEqual([{ pid: 1, signal: "SIGTERM" }]);
    await expect(harness.filesystem.exists(recordPath)).resolves.toBe(false);
  });

  it("keeps the record and signals nothing when the server's command line cannot be read", async () => {
    // why: dropping the record would leave the server running with nothing left to reap it by,
    // and the next start would find a listening port it has no claim on.
    const harness = await start({
      commandLines: [[1, [undefined]]],
      expectations: [serverSpawn()],
      spawnStartsListening: true,
    });
    await harness.started;

    await harness.adbServer.stop();

    expect(harness.supervisor.commandLineReads).toEqual([1]);
    expect(harness.supervisor.signals).toEqual([]);
    await expect(harness.filesystem.exists(recordPath)).resolves.toBe(true);
  });

  it("does nothing when no server was ever established", async () => {
    const harness = await start({ listening: true });
    await expect(harness.started).rejects.toBeInstanceOf(AdbServerUnavailableError);

    await harness.adbServer.stop();

    expect(harness.supervisor.signals).toEqual([]);
  });
});

interface StartOptions {
  readonly staleLog?: string;
  readonly commandLines?: readonly (readonly [number, readonly (string | undefined)[]])[];
  readonly expectations?: readonly ScriptedProcessExpectation[];
  readonly failLogWrite?: boolean;
  readonly failRecordWrite?: boolean;
  readonly listening?: boolean;
  readonly livePids?: readonly number[];
  readonly port?: number;
  readonly probe?: FakeTcpProbe;
  readonly rawRecord?: string;
  readonly spawnDies?: boolean;
  readonly record?: { readonly pid: number; readonly port: number; readonly startedAt: number };
  readonly spawnStartsListening?: boolean;
}

/**
 * why: Builds a supervisor and calls `start()` without awaiting it, so a test can drive the
 * clock and the signals while the call is still in flight.
 */
async function start(options: StartOptions = {}) {
  const configuredPort = options.port ?? port;
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(home);
  await seedRecord(filesystem, options);
  await seedStaleLog(filesystem, options);

  const clock = new FakeClock();
  const probe =
    options.probe ?? new FakeTcpProbe(options.listening === true ? [configuredPort] : []);
  const runner = new ScriptedProcessRunner(options.expectations ?? []);
  const supervisor = new SignallingSupervisor(options.livePids ?? []);
  for (const [pid, lines] of options.commandLines ?? [])
    supervisor.answerCommandLine(pid, ...lines);
  const spawned = observeSpawns({ configuredPort, options, probe, runner, supervisor });

  failWrites(filesystem, options);

  const adbServer = new AdbServerSupervisor({
    adbPath: adb,
    clock,
    env: { ANDROID_HOME: "/android-sdk", PATH: "/usr/bin" },
    filesystem,
    logPath,
    port: configuredPort,
    processRunner: runner,
    processSupervisor: supervisor,
    recordPath,
    tcpProbe: probe,
  });
  const started = adbServer.start();
  // why: Nothing awaits a refusal until the test does, and an unobserved rejection in the
  // meantime is noise vitest reports as a failure.
  started.catch(() => undefined);

  return { adbServer, clock, filesystem, ...spawned, probe, runner, started, supervisor };
}

async function seedStaleLog(filesystem: MemoryFilesystem, options: StartOptions): Promise<void> {
  if (options.staleLog === undefined) return;
  await filesystem.mkdirp(`${home}/logs`);
  await filesystem.writeFileAtomic(logPath, options.staleLog, { mode: 0o644 });
}

function failWrites(filesystem: MemoryFilesystem, options: StartOptions): void {
  if (options.failRecordWrite !== true && options.failLogWrite !== true) return;
  const writeFileAtomic = filesystem.writeFileAtomic.bind(filesystem);
  vi.spyOn(filesystem, "writeFileAtomic").mockImplementation(
    async (path, contents, writeOptions) => {
      if (path === recordPath && options.failRecordWrite === true) throw new Error("ENOSPC");
      if (path === logPath && options.failLogWrite === true) throw new Error("EACCES");
      await writeFileAtomic(path, contents, writeOptions);
    },
  );
}

async function seedRecord(filesystem: MemoryFilesystem, options: StartOptions): Promise<void> {
  const contents =
    options.rawRecord ??
    (options.record === undefined ? undefined : JSON.stringify(options.record));

  if (contents !== undefined) {
    await filesystem.writeFileAtomic(recordPath, contents);
  }
}

/**
 * why: Wraps the spawned handle so the test can see what was done to it, and gives the fake
 * process supervisor the truth the real one would have: a child that spawned is a process
 * that exists until something kills it. The supervisor asks, because a probe answering
 * "listening" proves only that *something* is serving the port.
 */
function observeSpawns(context: {
  readonly configuredPort: number;
  readonly options: StartOptions;
  readonly probe: FakeTcpProbe;
  readonly runner: ScriptedProcessRunner;
  readonly supervisor: SignallingSupervisor;
}) {
  const { configuredPort, options, probe, runner, supervisor } = context;
  const kills: NodeJS.Signals[] = [];
  const unrefs: number[] = [];
  const spawn = runner.spawn.bind(runner);
  const childSurvives = options.spawnDies !== true;

  vi.spyOn(runner, "spawn").mockImplementation((command, args, spawnOptions) => {
    const handle = spawn(command, args, spawnOptions);
    if (childSurvives) {
      supervisor.markAlive(handle.pid);
    }
    // why: A dying child models a lost race for the port, so somebody else is serving it.
    if (options.spawnStartsListening === true || !childSurvives) {
      probe.startListening(configuredPort);
    }

    return {
      pid: handle.pid,
      stderr: handle.stderr,
      stdout: handle.stdout,
      kill(signal) {
        kills.push(signal ?? "SIGTERM");
        supervisor.markDead(handle.pid);
        handle.kill(signal);
      },
      unref: () => {
        unrefs.push(handle.pid);
        handle.unref();
      },
      wait: () => handle.wait(),
    };
  });

  return { kills, unrefs };
}

function serverSpawn(): ScriptedProcessExpectation {
  return { hangs: true, match: { args: ["-P", "5038", "nodaemon", "server"], command: adb } };
}

const ownServerCommand = `${adb} -P 5038 nodaemon server`;

class SignallingSupervisor extends FakeProcessSupervisor {
  onSignal: ((pid: number, signal: NodeJS.Signals) => void) | undefined;

  override signal(
    pid: number,
    signal: NodeJS.Signals,
    options?: { readonly tree?: boolean },
  ): void {
    super.signal(pid, signal, options);
    this.onSignal?.(pid, signal);
  }
}

/**
 * why: Drives a fake clock forward until the work settles. The supervisor's waits are timer
 * loops, so each iteration schedules its next timer only after the previous one fires --
 * a single `advance` would run one iteration and stop.
 */
async function advancing<T>(clock: FakeClock, work: Promise<T>): Promise<T> {
  let settled = false;
  const tracked = work.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);

  for (let tick = 0; tick < 1_000 && !settled; tick += 1) {
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(100);
  }

  return tracked;
}
