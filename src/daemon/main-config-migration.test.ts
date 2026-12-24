import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, normalize } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeDeviceDataTables } from "../core/testing.js";
import { DAEMON_PROTOCOL_VERSION } from "../daemon-protocol/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import { STANDALONE_OFF, connectRetrying, start, stopDaemons } from "./test-main.js";
import { runningDaemons, temporaryDirectories } from "./test-server.js";

afterEach(stopDaemons);
afterEach(() => vi.restoreAllMocks());

/** why: the history opens on the real disk, so a test that decides when it opens holds the opener, and `startDaemon` resolves before the history has answered. */
function holdHistoryOpen(): () => void {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const open = NodeSqliteOpener.prototype.open;
  vi.spyOn(NodeSqliteOpener.prototype, "open").mockImplementation(async function (
    this: NodeSqliteOpener,
    path,
    options,
  ) {
    if (path.endsWith("history.db")) await gate;
    return open.call(this, path, options);
  });
  return release;
}

/** why: holds the first `realpath` of the config file once armed, which is where a settings change starts to write. */
class HeldRealpath extends MemoryFilesystem {
  #armed = false;
  #release = (): void => undefined;
  #entered = (): void => undefined;
  readonly entered = new Promise<void>((resolve) => {
    this.#entered = resolve;
  });
  arm(): () => void {
    this.#armed = true;
    return () => this.#release();
  }
  override async realpath(path: string): Promise<string> {
    if (this.#armed && path === CONFIG) {
      this.#armed = false;
      this.#entered();
      await new Promise<void>((resolve) => {
        this.#release = resolve;
      });
    }
    return super.realpath(path);
  }
}

type Role = "worker" | "gateway";
type Sink = MemoryLogSink;

const CHECKED = "debug: config.json was checked for old setting names";
const CONFIG = "/cfg/config.json";
const BACKUP = normalize(`${CONFIG}.before-1.2.3`);

const lines = (sink: Sink) => sink.records.map(({ level, message }) => `${level}: ${message}`);

/** why: the rewrite does not hold `startDaemon` up, so a test reads the file after the daemon has answered that it looked. */
const checked = (sink: Sink) => vi.waitFor(() => expect(lines(sink)).toContain(CHECKED));

/** why: a start the daemon refuses has stopped only when it says so, and `startDaemon` has resolved well before. */
const stopped = (sink: Sink) =>
  vi.waitFor(() =>
    expect(sink.records.map((record) => record.message)).toContain("Daemon stopped"),
  );

async function filesystemWith(file: string | undefined): Promise<MemoryFilesystem> {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/cfg");
  if (file !== undefined) await filesystem.writeFileAtomic(CONFIG, file);
  return filesystem;
}

const begin = (role: Role, filesystem: MemoryFilesystem, extra: Partial<StartDaemonOptions> = {}) =>
  start({ configPath: CONFIG, filesystem, role, ...extra });

// why: a gateway keeps no capacity settings, so its old name is the one core drops everywhere.
const OLD_FILES: Record<Role, { file: object; now: object }> = {
  worker: {
    file: {
      limits: { maxRunning: 2 },
      ramBudget: { iosBytesPerDevice: 999_999_937 },
      capacity: { config: { limits: { maxRunning: 7 } } },
      nope: "VALUE-4417",
      ios: { slim: { categories: ["siri", "store"], include: ["com.apple.apsd"] } },
    },
    now: {
      capacity: {
        config: { limits: { maxRunning: 7 }, ramBudget: { iosBytesPerDevice: 999_999_937 } },
      },
      nope: "VALUE-4417",
      ios: {
        slim: {
          except: [
            "widgets",
            "search",
            "icloud",
            "pim",
            "web",
            "family",
            "health",
            "photos",
            "apps",
            "messaging",
            "connectivity",
            "telemetry",
            "mdm",
            "other",
          ],
          keep: ["com.apple.apsd"],
        },
      },
    },
  },
  gateway: {
    file: { eventLog: { rotateBytes: 5_123_457 }, log: { level: "info" } },
    now: { eventLog: {}, log: { level: "info" } },
  },
};

describe("a daemon that runs rewrites config.json with the new setting names", () => {
  it.each(["worker", "gateway"] as const)(
    "on a %s: the file has the new names, the backup the old text, and a second start writes nothing",
    async (role) => {
      const { file, now } = OLD_FILES[role];
      const old = JSON.stringify(file);
      const filesystem = await filesystemWith(old);

      const { sink } = await begin(role, filesystem);
      await checked(sink);

      expect(JSON.parse(await filesystem.readFile(CONFIG))).toEqual(now);
      expect(await filesystem.readFile(BACKUP)).toBe(old);
      expect(((await filesystem.stat(BACKUP)).mode ?? 0) & 0o777).toBe(0o600);
      const said = lines(sink);
      expect(said).toContain(
        `info: config.json now has the new setting names. The old file is ${BACKUP}`,
      );
      expect(said.filter((line) => line.includes("was dropped"))).toHaveLength(1);
      // why: a value of the file in a line would be a leak: the distinctive values are looked for as they are, and the small ones, which a timestamp could hold, as the JSON text of a dump.
      for (const value of [
        "999999937",
        "VALUE-4417",
        "5123457",
        '"maxRunning":2',
        '"maxRunning":7',
        '"level":"info"',
      ]) {
        expect(said.join("\n")).not.toContain(value);
      }

      const written = (await filesystem.stat(CONFIG)).identity;
      const second = await begin(role, filesystem);
      await checked(second.sink);

      expect((await filesystem.stat(CONFIG)).identity).toBe(written);
      expect(lines(second.sink).filter((line) => line.includes("config.json now has"))).toEqual([]);
      expect(await filesystem.readFile(BACKUP)).toBe(old);
    },
  );

  it("on a linked file: the target is rewritten, the link stays, and the backup is beside the link", async () => {
    const filesystem = await filesystemWith(undefined);
    await filesystem.mkdirp("/kept");
    await filesystem.writeFileAtomic(
      "/kept/real.json",
      JSON.stringify({ limits: { maxRunning: 2 } }),
    );
    filesystem.defineSymlink(CONFIG, "/kept/real.json");

    const { sink } = await begin("worker", filesystem);
    await checked(sink);

    expect((await filesystem.lstat(CONFIG)).kind).toBe("symlink");
    expect(JSON.parse(await filesystem.readFile("/kept/real.json"))).toEqual({
      capacity: { config: { limits: { maxRunning: 2 } } },
    });
    expect(JSON.parse(await filesystem.readFile(BACKUP))).toEqual({ limits: { maxRunning: 2 } });
  });

  it("with a settings.set in flight when the rewrite starts: the change is written first, with the backup, and the rewrite finds nothing left to carry", async () => {
    const filesystem = new HeldRealpath();
    await filesystem.mkdirp("/cfg");
    await filesystem.writeFileAtomic(CONFIG, JSON.stringify({ limits: { maxRunning: 2 } }));
    const releaseHistory = holdHistoryOpen();
    const { daemon, sink } = await begin("worker", filesystem);
    const releaseChange = filesystem.arm();

    const change = daemon.dispatch(
      "settings.set",
      { set: { "log.level": "warn" }, unset: [] },
      { manageEventSubscription: () => undefined, via: "socket", principal: "op", role: "admin" },
    );
    await filesystem.entered;
    releaseHistory();
    // why: whole event-loop turns, not wall time: a rewrite that does not wait for the change makes its backup within them.
    for (let turn = 0; turn < 100 && !(await filesystem.exists(BACKUP)); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    releaseChange();
    await change;
    await checked(sink);

    expect(JSON.parse(await filesystem.readFile(CONFIG))).toEqual({
      capacity: { config: { limits: { maxRunning: 2 } } },
      log: { level: "warn" },
    });
    expect(JSON.parse(await filesystem.readFile(BACKUP))).toEqual({ limits: { maxRunning: 2 } });
    expect(lines(sink).filter((line) => line.includes("config.json now has"))).toEqual([
      `info: config.json now has the new setting names. The old file is ${BACKUP}`,
    ]);
  });
});

describe("a start that does not end well leaves config.json as it was", () => {
  const old = JSON.stringify(OLD_FILES.worker.file);

  const untouched = async (filesystem: MemoryFilesystem) => {
    expect(await filesystem.readFile(CONFIG)).toBe(old);
    expect(await filesystem.exists(BACKUP)).toBe(false);
  };

  // why: the history file lives on the real disk, so the version a newer Simlock would have written is put into the one a first start made.
  it.each(["worker", "gateway"] as const)(
    "on a %s whose history a newer Simlock wrote, which stops the daemon after startDaemon resolved",
    async (role) => {
      const first = await begin(role, await filesystemWith(undefined));
      await checked(first.sink);
      await first.daemon.stop("test");
      const database = await new NodeSqliteOpener().open(join(first.directory, "history.db"), {
        readOnly: false,
      });
      database.exec(
        "INSERT OR REPLACE INTO projection_versions (name, version, rebuilding) VALUES ('usage', 999, 0)",
      );
      database.close();

      const filesystem = await filesystemWith(old);
      const releaseHistory = holdHistoryOpen();
      const { sink } = await begin(role, filesystem, { dataDirectory: first.directory });
      releaseHistory();
      await stopped(sink);

      expect(lines(sink)).toContain("error: The event history could not start");
      expect(lines(sink)).not.toContain(CHECKED);
      await untouched(filesystem);
    },
  );

  it("on a worker stopped before its startup read ended", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock-migration-stop-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const sink = new MemoryLogSink();
    const filesystem = await filesystemWith(old);
    const socketPath = resolveDaemonSocketPath(directory);
    const starting = startDaemon({
      clock,
      configOverrides: STANDALONE_OFF,
      configPath: CONFIG,
      dataDirectory: directory,
      drivers: [
        new FakeDriver({
          availableOsVersions: ["26.5"],
          clock,
          latencyMs: { listManaged: 30_000 },
          platform: "ios",
        }),
      ],
      deviceDataTables: fakeDeviceDataTables,
      filesystem,
      ...hostFakes(),
      logger: new JsonLinesLogger({ clock, level: "debug", sink }),
      socketPath,
      version: "1.2.3",
    });

    const client = await connectRetrying(socketPath);
    try {
      let secret = "";
      await vi.waitFor(async () => {
        secret = (await filesystem.readFile(join(directory, "admin.token"))).trim();
      });
      await client.request("hello", {
        clientVersion: "test",
        credential: secret,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
      });
      expect((await client.request("daemon.stop", {})).ok).toBe(true);
    } finally {
      client.socket.end();
    }
    clock.advance(30_000);
    runningDaemons.push(await starting);
    await stopped(sink);

    expect(lines(sink)).not.toContain(CHECKED);
    await untouched(filesystem);
  });

  it("on a worker whose HTTP port is taken", async () => {
    const filesystem = await filesystemWith(old);
    const { port, started: occupier } = await startOnFreePort(
      (free) =>
        new Promise<Server>((resolve, reject) => {
          const server = createServer();
          server.once("error", reject);
          server.listen(free, "127.0.0.1", () => resolve(server));
        }),
    );
    try {
      const directory = await mkdtemp(join(tmpdir(), "simlock-migration-port-"));
      temporaryDirectories.push(directory);
      const sink = new MemoryLogSink();
      const clock = new FakeClock(1_000);
      await expect(
        startDaemon({
          clock,
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
          configPath: CONFIG,
          dataDirectory: directory,
          drivers: [new FakeDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" })],
          deviceDataTables: fakeDeviceDataTables,
          filesystem,
          ...hostFakes(),
          logger: new JsonLinesLogger({ clock, level: "debug", sink }),
          version: "1.2.3",
        } as StartDaemonOptions),
      ).rejects.toThrow(/EADDRINUSE|address already in use/i);
      await stopped(sink);
      expect(lines(sink)).not.toContain(CHECKED);
    } finally {
      await new Promise((resolve) => occupier.close(resolve));
    }

    await untouched(filesystem);
  });
});

describe("a file that cannot be rewritten leaves the daemon running and says why", () => {
  const old = JSON.stringify({ limits: { maxRunning: 2 } });

  const linked = async (): Promise<MemoryFilesystem> => {
    const filesystem = await filesystemWith(undefined);
    await filesystem.mkdirp("/kept");
    await filesystem.writeFileAtomic("/kept/real.json", old);
    filesystem.defineSymlink(CONFIG, "/kept/real.json");
    return filesystem;
  };

  it.each([
    ["has mode 0444", async () => filesystemWith(old), CONFIG, "mode"],
    ["is a link to a file with mode 0444", linked, "/kept/real.json", "mode"],
    [
      "is locked against writes, as by a deny rule or an immutable flag",
      async () => filesystemWith(old),
      CONFIG,
      "lock",
    ],
    ["is a link to a locked file", linked, "/kept/real.json", "lock"],
  ])(
    "a file that %s: no backup, the read-only line, the file as it was",
    async (_name, make, target, how) => {
      const filesystem: MemoryFilesystem = await make();
      if (how === "mode") filesystem.defineAttributes(target, { mode: 0o444 });
      else filesystem.defineLocked(target);

      const { daemon, sink } = await begin("worker", filesystem);
      await checked(sink);

      expect(daemon.health).toBe("running");
      expect(await filesystem.readFile(CONFIG)).toBe(old);
      expect(await filesystem.exists(BACKUP)).toBe(false);
      expect(lines(sink)).toContain(
        "warn: config.json keeps its old setting names, which are carried over at every start: it is read-only",
      );
    },
  );

  it.each([
    [
      "the write fails with EACCES, as under a deny rule on delete",
      "/kept/real.json",
      "EACCES",
      true,
    ],
    ["the backup cannot be written", BACKUP, "EACCES", false],
  ])(
    "when %s: config.json is as it was, the line has the error, and a backup that was made stays and is named",
    async (_name, failing, code, backedUp) => {
      const filesystem = await linked();
      filesystem.defineFailure(failing, code);

      const { daemon, sink } = await begin("worker", filesystem);
      await checked(sink);

      expect(daemon.health).toBe("running");
      expect(await filesystem.readFile(CONFIG)).toBe(old);
      const keeping = lines(sink).filter((line) =>
        line.startsWith(
          "warn: config.json keeps its old setting names, which are carried over at every start: ",
        ),
      );
      expect(keeping).toHaveLength(1);
      expect(keeping[0]).toContain(code);
      // why: a path made to fail fails an existence check too, so the folder's listing says whether the copy is there.
      const listed = await filesystem.readdir("/cfg");
      expect(listed.includes(basename(BACKUP))).toBe(backedUp);
      if (backedUp) {
        expect(await filesystem.readFile(BACKUP)).toBe(old);
        expect(keeping[0]).toContain(`The old file is ${BACKUP}`);
      }
    },
  );

  it("when the write fails and a backup was already there: that backup stays as it was and the line does not name it as this file's", async () => {
    const filesystem = await linked();
    await filesystem.writeFileAtomic(BACKUP, "mine");
    filesystem.defineFailure("/kept/real.json", "EACCES");

    const { sink } = await begin("worker", filesystem);
    await checked(sink);

    expect(await filesystem.readFile(BACKUP)).toBe("mine");
    const keeping = lines(sink).filter((line) => line.includes("keeps its old setting names"));
    expect(keeping).toHaveLength(1);
    expect(keeping[0]).toContain("EACCES");
    expect(keeping[0]).not.toContain("The old file is");
  });

  // why: the file is changed between the start's read and the rewrite's, as an operator's editor would.
  class EditedAfterRead extends MemoryFilesystem {
    #edited = false;
    constructor(private readonly after: string) {
      super();
    }
    override async readFile(path: string): Promise<string> {
      const text = await super.readFile(path);
      if (path === CONFIG && !this.#edited) {
        this.#edited = true;
        await this.writeFileAtomic(CONFIG, this.after);
      }
      return text;
    }
  }

  it.each([
    [
      "a value the loader refuses",
      { limits: { maxRunning: 0 } },
      "capacity.config.limits.maxRunning",
    ],
    [
      "a fault under a secret key",
      { limits: { maxRunning: 2 }, gateway: { token: 5 } },
      "gateway.token",
    ],
  ])(
    "a file edited after the start to hold %s is left alone and the log names it",
    async (_name, edited, key) => {
      const after = JSON.stringify(edited);
      const filesystem = new EditedAfterRead(after);
      await filesystem.mkdirp("/cfg");
      await filesystem.writeFileAtomic(CONFIG, old);

      const { daemon, sink } = await begin("worker", filesystem);
      await checked(sink);

      expect(daemon.health).toBe("running");
      expect(await filesystem.readFile(CONFIG)).toBe(after);
      expect(await filesystem.exists(BACKUP)).toBe(false);
      const said = lines(sink).filter((line) => line.includes("was not rewritten"));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(key);
      if (key === "gateway.token") expect(said[0]).toContain("holds a secret");
    },
  );
});
