import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { connectSimlockAdmin } from "../admin/index.js";
import { buildCliEnvironment, type CliEnvironment, runCli } from "../cli/index.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import type { DispatchSession } from "../dispatch/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { SystemClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import {
  FakeDaemonLauncher,
  FakeNpmCli,
  FakeUpdaterLauncher,
  type NpmReleaseOutcome,
  resolveDaemonSocketPath,
} from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import type { DaemonServer } from "./server.js";
import { stopDaemons } from "./test-main.js";
import { openUplink } from "./test-relay-support.js";
import { runningDaemons, temporaryDirectories } from "./test-server.js";

afterEach(stopDaemons);

const operator: DispatchSession = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "test-operator",
  role: "admin",
};

const DRIVER = { platform: "android", model: "Pixel-A" } as const;

interface Started {
  readonly daemon: DaemonServer;
  readonly directory: string;
  readonly url: string;
  readonly secret: string;
}

async function startOn(options: Partial<StartDaemonOptions>, http = true): Promise<Started> {
  const directory = await mkdtemp(join(tmpdir(), "simlock-older-"));
  temporaryDirectories.push(directory);
  const { port, started: daemon } = await startOnFreePort((port) =>
    startDaemon({
      ...hostFakes(),
      dataDirectory: directory,
      filesystem: new MemoryFilesystem(),
      logger: new NoopLogger(),
      ...options,
      configOverrides: {
        ...(http ? { http: { enabled: true, host: "127.0.0.1", port } } : {}),
        ...options.configOverrides,
      },
    } as StartDaemonOptions),
  );
  runningDaemons.push(daemon);
  const { secret } = await daemon.dispatch(
    "token.create",
    { label: "operator", role: "operator" },
    operator,
  );
  return { daemon, directory, secret, url: `http://127.0.0.1:${String(port)}` };
}

const GATEWAY_VERSION = "0.14.0";
async function startGateway(
  own: { readonly launcher?: FakeUpdaterLauncher; readonly npm?: FakeNpmCli } = {},
): Promise<Started> {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/opt/simlock");
  return startOn({
    drivers: [],
    filesystem,
    npm: own.npm ?? new FakeNpmCli({ view: [{ ok: true, output: GATEWAY_VERSION }] }),
    role: "gateway",
    updater: {
      launcher: own.launcher ?? new FakeUpdaterLauncher(),
      otherRoleRunning: async () => false,
      packageRoot: "/opt/simlock",
    },
    version: GATEWAY_VERSION,
  });
}

class RegistryNpm extends FakeNpmCli {
  constructor(latest: string) {
    super({ globalRoot: [{ ok: true, output: "/opt" }], view: [{ ok: true, output: latest }] });
  }

  /** why: what every release here says it reads; `undefined` is a release that says nothing. */
  databases: unknown;

  override async view(spec: string): Promise<NpmReleaseOutcome> {
    const latest = await super.view(spec);
    const version = spec.slice("simlock@".length);
    if (!latest.ok) return latest;
    const output = version === "latest" ? latest.output : version;
    return { ok: true, output, databases: this.databases };
  }
}

interface Row {
  readonly running: string;
  readonly asked?: string;
  readonly latest?: string;
  readonly flag?: true;
}

async function startWorker(
  { running, latest = "0.15.0" }: Row,
  join?: { readonly gateway: Started; readonly allows: boolean; readonly incompatible: boolean },
  alone: {
    readonly allows?: true;
    readonly launcher?: FakeUpdaterLauncher;
    readonly npm?: RegistryNpm;
  } = {},
) {
  const npm = alone.npm ?? new RegistryNpm(latest);
  const launcher = alone.launcher ?? new FakeUpdaterLauncher();
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/opt/simlock");
  const joined =
    join === undefined
      ? undefined
      : {
          url: join.gateway.url.replace("http", "ws"),
          token: (
            await join.gateway.daemon.dispatch(
              "token.create",
              { label: "worker", role: "worker" },
              operator,
            )
          ).secret,
          ...(join.allows ? { allowDowngrade: true } : {}),
        };
  const started = await startOn(
    {
      configOverrides: {
        capabilities: { fseventsd: { enabled: false } },
        // why: the daily check asks npm too, and a refusal is held to asking it nothing.
        update: { check: false },
        ...(joined === undefined ? {} : { gateway: joined }),
        ...(alone.allows === true ? { gateway: { allowDowngrade: true } } : {}),
      },
      deviceDataTables: fakeDeviceDataTables,
      drivers: [
        new FakeDriver({
          availableOsVersions: ["18.0"],
          clock: new SystemClock(),
          knownModels: [DRIVER.model],
          platform: DRIVER.platform,
        }),
      ],
      filesystem,
      npm,
      ...(join?.incompatible === true ? { protocolVersion: { max: 55, min: 55 } } : {}),
      updater: { launcher, otherRoleRunning: async () => false, packageRoot: "/opt/simlock" },
      version: running,
    },
    join === undefined,
  );
  return { ...started, launcher, npm };
}

type Worker = Awaited<ReturnType<typeof startWorker>>;

/** why: a command as a user types it, through the CLI's own parser, over the daemon's real socket. An update that starts is left at once, as the fake updater never ends. */
async function cli(argv: readonly string[], { directory, secret }: Started) {
  const printed = { stderr: "", stdout: "" };
  const signals = new EventEmitter();
  const environment = buildCliEnvironment(
    {
      clock: new SystemClock(),
      daemonHome: { dataDirectory: directory, gatewayPresent: false, role: "worker" },
      filesystem: new MemoryFilesystem(),
      homeDirectory: "/home/operator",
      hostPlatform: "linux",
      ipc: new MemoryIpcTransport(),
      launcher: new FakeDaemonLauncher(),
      runTool: async () => ({ outcome: "not-found" }),
      stderr: { write: (value) => (printed.stderr += value) },
      stdout: { write: (value) => (printed.stdout += value) },
      systemStats: new FakeSystemStats({ cpuCount: 2, totalRamBytes: 2 ** 30 }),
      workingDirectory: "/work",
    },
    {},
  );
  const exit = await runCli(argv, {
    ...environment,
    connectAdmin: () =>
      connectSimlockAdmin({ credential: secret, endpoint: resolveDaemonSocketPath(directory) }),
    signals: signals as unknown as CliEnvironment["signals"],
    sleep: async () => void signals.emit("SIGINT"),
  });
  // why: a notice may come first; the error is the last line.
  const last = printed.stderr.trim().split("\n").at(-1) ?? "";
  const error = exit === 0 ? undefined : (JSON.parse(last) as { error: Refusal }).error;
  return { exit, error, stdout: printed.stdout };
}

interface Refusal {
  readonly code: string;
  readonly message: string;
}

/** why: what one surface answered, in the words of the table. */
interface Outcome {
  readonly result: "up to date" | "installs" | "refused";
  readonly error?: Refusal | undefined;
}

const cliOutcome = ({ exit, error, stdout }: Awaited<ReturnType<typeof cli>>): Outcome => {
  if (exit === 2) return { result: "refused", error };
  expect({ exit, error }).toEqual({ exit: 0, error: undefined });
  return { result: stdout.startsWith("Updating ") ? "installs" : "up to date" };
};

async function post(path: string, body: unknown, { secret, url }: Started): Promise<Outcome> {
  const response = await fetch(`${url}${path}`, {
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    method: "POST",
  });
  const answer = (await response.json()) as { error?: Refusal; upToDate?: boolean };
  if (response.status === 409) return { result: "refused", error: answer.error };
  expect(answer.error).toBeUndefined();
  return { result: answer.upToDate === true ? "up to date" : "installs" };
}

const flags = ({ asked, flag }: Row): string[] => [
  ...(asked === undefined ? [] : ["--version", asked]),
  ...(flag === true ? ["--allow-downgrade"] : []),
];
const bodyOf = ({ asked, flag }: Row) => ({
  ...(asked === undefined ? {} : { version: asked }),
  ...(flag === true ? { allowDowngrade: true } : {}),
});

/** why: a refusal leaves no trace: npm was asked nothing, no update runs or was announced, and a lease is granted. */
async function untouched(worker: Worker): Promise<void> {
  expect(worker.npm.calls).toEqual([]);
  await servesOn(worker);
}

async function servesOn({ daemon, launcher }: Worker): Promise<void> {
  expect(launcher.launches).toEqual([]);
  const { daemon: status } = await daemon.dispatch("status.get", {}, operator);
  expect(status.update).toBeNull();
  const events = await daemon.dispatch("events.replay", {}, operator);
  expect(events.filter(({ event }) => event.startsWith("daemon.update-"))).toEqual([]);
  const { lease } = await daemon.dispatch("lease.request", DRIVER, operator);
  await daemon.dispatch("lease.release", { leaseId: lease.id }, operator);
}

// why: the rows of "Older versions" in #2854. `alone` is a daemon asked itself; the two others come over a gateway's link, by the worker's `gateway.allowDowngrade`. One rule sits behind four surfaces, so each row runs through real daemons on every one.
const ROWS: readonly (Row & {
  readonly alone: Outcome["result"];
  readonly off: Outcome["result"];
  readonly on: Outcome["result"];
})[] = [
  { running: "0.14.0", latest: "0.13.0", alone: "up to date", off: "up to date", on: "up to date" },
  { running: "0.14.0", asked: "0.14.0", alone: "up to date", off: "up to date", on: "up to date" },
  { running: "0.14.0", asked: "0.15.0", alone: "installs", off: "installs", on: "installs" },
  { running: "0.14.0-rc.1", asked: "0.14.0", alone: "installs", off: "installs", on: "installs" },
  { running: "0.14.0", asked: "0.14.0-rc.1", alone: "refused", off: "refused", on: "refused" },
  { running: "0.14.0", asked: "0.13.0", alone: "refused", off: "refused", on: "refused" },
  {
    running: "0.14.0",
    asked: "0.13.0",
    flag: true,
    alone: "installs",
    off: "refused",
    on: "installs",
  },
];

const CASES = ROWS.map(
  (row) =>
    [
      `${row.running}, asked for ${row.asked ?? `nothing with ${row.latest} the latest`}${row.flag === true ? ", with the flag" : ""}`,
      row,
    ] as const,
);

describe("an older version is installed only when asked for", () => {
  it.each(CASES)(
    "%s: simlock update and POST /v1/update answer as the table says",
    async (_name, row) => {
      for (const surface of ["cli", "http"] as const) {
        const worker = await startWorker(row);
        const outcome =
          surface === "cli"
            ? cliOutcome(await cli(["update", ...flags(row)], worker))
            : await post("/v1/update", bodyOf(row), worker);
        expect(outcome.result, surface).toBe(row.alone);
        if (outcome.result === "installs") {
          expect(worker.launcher.launches).toMatchObject([{ from: row.running, to: row.asked }]);
        }
        if (outcome.result !== "refused") continue;
        expect(outcome.error).toEqual({
          code: "UPDATE_DOWNGRADE",
          message: `simlock ${row.asked} is older than the running ${row.running}. To go back, add ${surface === "cli" ? "--allow-downgrade" : '"allowDowngrade": true'}.`,
        });
        await untouched(worker);
      }
    },
  );

  it.each(CASES)(
    "%s: a gateway's worker update, connected or incompatible, answers as the table says with and without the worker's gateway.allowDowngrade",
    async (_name, row) => {
      const gateway = await startGateway();
      for (const [allows, incompatible, surface] of [
        [false, false, "cli"],
        [false, true, "http"],
        [true, false, "http"],
        [true, true, "cli"],
      ] as const) {
        const at = JSON.stringify({ allows, incompatible, surface });
        const worker = await startWorker(row, { gateway, allows, incompatible });
        const id = await vi.waitFor(
          async () => {
            const { workers } = await gateway.daemon.dispatch("worker.list", {}, operator);
            const found = workers.find(
              ({ connection }) => connection === (incompatible ? "incompatible" : "connected"),
            );
            expect(found?.version, at).toBe(row.running);
            return found?.id ?? "";
          },
          { timeout: 15_000 },
        );

        const outcome =
          surface === "cli"
            ? cliOutcome(await cli(["worker", "update", id, "--detach", ...flags(row)], gateway))
            : await post(`/v1/workers/${id}/update`, bodyOf(row), gateway);

        expect(outcome.result, at).toBe(allows ? row.on : row.off);
        if (outcome.result === "installs") {
          expect(worker.launcher.launches, at).toMatchObject([{ to: row.asked }]);
        }
        if (outcome.result === "refused") {
          expect(outcome.error?.code, at).toBe("UPDATE_DOWNGRADE");
          expect(outcome.error?.message, at).toContain("gateway.allowDowngrade");
          expect(outcome.error?.message.includes("--allow-downgrade"), at).toBe(row.flag !== true);
          await untouched(worker);
        }
        await worker.daemon.stop("test");
        runningDaemons.splice(runningDaemons.indexOf(worker.daemon), 1);
        await vi.waitFor(async () => {
          const { workers } = await gateway.daemon.dispatch("worker.list", {}, operator);
          expect(workers.find((view) => view.id === id)?.connection).toBe("disconnected");
        });
      }
    },
  );
});

const DOWNGRADE = {
  code: "UPDATE_DOWNGRADE",
  message:
    "simlock 0.13.0 is older than the running 0.14.0. This worker does not let its gateway install an older version. To allow it, run simlock config set gateway.allowDowngrade true and simlock daemon restart on the worker's machine.",
};

describe("a bare daemon.update, as an older gateway, an older CLI or updateDaemon() sends it", () => {
  it("is refused on the gateway's link unless the worker allows it, forced or not, while an admin of the worker goes back without being asked", async () => {
    const back = { version: "0.13.0" };
    const refusing = await startWorker({ running: "0.14.0" });
    const link = await openUplink(refusing.daemon);
    for (const input of [back, { ...back, force: true }]) {
      await expect(link.wire.call("daemon.update", input)).rejects.toMatchObject(DOWNGRADE);
    }
    await untouched(refusing);
    await expect(
      link.wire.call("daemon.update", { version: "0.15.0" }),
      "the version an automatic update sends",
    ).resolves.toMatchObject({ started: true });

    const allowing = await startWorker({ running: "0.14.0" }, undefined, { allows: true });
    const allowed = await openUplink(allowing.daemon);
    await expect(allowed.wire.call("daemon.update", back)).resolves.toMatchObject({
      started: true,
      resolved: "0.13.0",
    });

    const own = await startWorker({ running: "0.14.0" });
    const admin = await connectSimlockAdmin({
      credential: own.secret,
      endpoint: resolveDaemonSocketPath(own.directory),
    });
    await expect(admin.updateDaemon(back)).resolves.toMatchObject({ started: true });
    await admin.close();
  });

  it("follows the update that runs, over every surface, and the gateway's force ends its wait", async () => {
    const worker = await startWorker({ running: "0.14.0" });
    await worker.daemon.dispatch("lease.request", DRIVER, operator);
    await worker.daemon.dispatch("daemon.update", { version: "0.15.0" }, operator);
    const link = await openUplink(worker.daemon);
    const following = { started: false, update: { stage: "waiting", to: "0.15.0" } };

    await expect(link.wire.call("daemon.update", { version: "0.13.0" })).resolves.toMatchObject(
      following,
    );
    expect(cliOutcome(await cli(["update", "--version", "0.13.0"], worker)).result).toBe(
      "installs",
    );
    expect((await post("/v1/update", { version: "0.13.0" }, worker)).result).toBe("installs");
    expect(worker.launcher.launches).toEqual([]);

    await expect(
      link.wire.call("daemon.update", { version: "0.13.0", force: true }),
    ).resolves.toMatchObject({ update: { stage: "installing", to: "0.15.0" } });
    expect(worker.launcher.launches).toMatchObject([{ to: "0.15.0" }]);
  });

  it("is refused when npm gives an older version for a newer one that was named", async () => {
    class LooseNpm extends RegistryNpm {
      override async view() {
        return { ok: true, output: "0.13.0" } as const;
      }
    }
    const worker = await startWorker({ running: "0.14.0" }, undefined, {
      npm: new LooseNpm("0.13.0"),
    });

    await expect(
      worker.daemon.dispatch("daemon.update", { version: "0.15.0-01" }, operator),
    ).rejects.toMatchObject({
      code: "UPDATE_DOWNGRADE",
      message:
        "simlock 0.13.0 is older than the running 0.14.0. npm gave it for 0.15.0-01. Name the exact version.",
    });
    expect(worker.launcher.launches).toEqual([]);
  });
});

type Versions = Record<string, Record<string, number>>;

/** why: the versions the files on the disk hold, read as another program would. */
async function versionsIn(directory: string): Promise<Versions> {
  const read = async (file: string, sql: string) => {
    const database = await new NodeSqliteOpener().open(join(directory, file), { readOnly: true });
    try {
      const rows = database.prepare(sql).all();
      return Object.fromEntries(rows.map(({ part, version }) => [String(part), Number(version)]));
    } finally {
      database.close();
    }
  };
  return {
    "state.db": await read("state.db", "SELECT owner AS part, version FROM schema_versions"),
    "history.db": await read("history.db", "SELECT name AS part, version FROM projection_versions"),
  };
}

const refusalOf = (release: string, file: string, part: string, stored: number, reads: number) => ({
  code: "UPDATE_DATABASE_NEWER",
  message: `simlock ${release} cannot read this daemon's ${file} (${part} is at version ${String(stored)}, it reads up to ${String(reads)}). Nothing changed.`,
});

const withVersion = (
  versions: Versions,
  file: string,
  part: string,
  version: number,
): Versions => ({
  ...versions,
  [file]: { ...versions[file], [part]: version },
});

describe("a release that cannot read this daemon's databases (ADR 0147 §8)", () => {
  it.each(["worker", "gateway"] as const)(
    "is refused on a %s for any one part its files hold at a higher version than the release reads, and is installed when it reads them all, lacks a part, or has no list that can be read",
    async (role) => {
      const failing = new FakeUpdaterLauncher({ exit: 1 });
      const npm = new RegistryNpm("0.13.0");
      const { daemon, directory } =
        role === "worker"
          ? await startWorker({ running: "0.14.0" }, undefined, { launcher: failing, npm })
          : await startGateway({ launcher: failing, npm });
      // why: a part no driver of this daemon opens, and one that is past the code's version, count as the file has them.
      const database = await new NodeSqliteOpener().open(join(directory, "state.db"), {
        readOnly: false,
      });
      database.exec(
        "INSERT INTO schema_versions VALUES ('another-platform', 5); UPDATE schema_versions SET version = 99 WHERE owner = 'tokens'",
      );
      database.close();
      const stored = await vi.waitFor(async () => {
        const versions = await versionsIn(directory);
        expect(versions["history.db"]).toEqual({ usage: expect.any(Number) });
        return versions;
      });
      expect(stored["state.db"]).toMatchObject({ "another-platform": 5, tokens: 99 });
      const back = () => daemon.dispatch("daemon.update", { version: "0.13.0" }, operator);

      for (const [file, parts] of Object.entries(stored)) {
        for (const [part, version] of Object.entries(parts)) {
          npm.databases = withVersion(stored, file, part, version - 1);
          await expect(back(), part).rejects.toMatchObject(
            refusalOf("0.13.0", file, part, version, version - 1),
          );
        }
      }
      expect(failing.launches).toEqual([]);

      const { tokens: _tokens, ...others } = stored["state.db"] ?? {};
      const readable: readonly unknown[] = [
        stored,
        withVersion(stored, "state.db", "tokens", 100),
        { ...stored, "state.db": others },
        { "state.db": stored["state.db"] },
        {},
        undefined,
        "what",
        { "state.db": { tokens: "1" } },
      ];
      for (const [index, databases] of readable.entries()) {
        npm.databases = databases;
        await expect(back(), JSON.stringify(databases)).resolves.toMatchObject({ started: true });
        expect(failing.launches).toHaveLength(index + 1);
        // why: the updater here always fails, which ends the update, so one daemon takes the next.
        await vi.waitFor(async () => {
          const { daemon: status } = await daemon.dispatch("status.get", {}, operator);
          expect(status.update).toBeNull();
        });
      }
    },
  );

  it("is refused over the CLI, HTTP and a gateway's link with the same words, forced or not, while the daemon serves on, and the next update to a release that can read them starts", async () => {
    const worker = await startWorker({ running: "0.14.0" }, undefined, { allows: true });
    const stored = await versionsIn(worker.directory);
    const registry = stored["state.db"]?.registry ?? 0;
    const refusal = refusalOf("0.13.0", "state.db", "registry", registry, registry - 1);
    worker.npm.databases = withVersion(stored, "state.db", "registry", registry - 1);
    const link = await openUplink(worker.daemon);

    const answered = await cli(["update", "--version", "0.13.0", "--allow-downgrade"], worker);
    expect(answered).toMatchObject({ exit: 2, error: refusal });
    const body = { version: "0.13.0", allowDowngrade: true };
    expect(await post("/v1/update", body, worker)).toEqual({ result: "refused", error: refusal });
    for (const input of [{ version: "0.13.0" }, { version: "0.13.0", force: true }]) {
      await expect(link.wire.call("daemon.update", input)).rejects.toMatchObject(refusal);
    }
    await servesOn(worker);

    worker.npm.databases = stored;
    expect((await post("/v1/update", {}, worker)).result).toBe("installs");
    expect(worker.launcher.launches).toMatchObject([{ to: "0.15.0" }]);
  });
});
