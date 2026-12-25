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
  resolveDaemonSocketPath,
} from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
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
const startGateway = (): Promise<Started> =>
  startOn({
    drivers: [],
    npm: new FakeNpmCli({ view: [{ ok: true, output: GATEWAY_VERSION }] }),
    role: "gateway",
    version: GATEWAY_VERSION,
  });

class RegistryNpm extends FakeNpmCli {
  constructor(latest: string) {
    super({ globalRoot: [{ ok: true, output: "/opt" }], view: [{ ok: true, output: latest }] });
  }

  override async view(spec: string) {
    const latest = await super.view(spec);
    const version = spec.slice("simlock@".length);
    return version === "latest" ? latest : ({ ok: true, output: version } as const);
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
  alone: { readonly allows?: true; readonly npm?: RegistryNpm } = {},
) {
  const npm = alone.npm ?? new RegistryNpm(latest);
  const launcher = new FakeUpdaterLauncher();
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
async function untouched({ daemon, launcher, npm }: Worker): Promise<void> {
  expect(npm.calls).toEqual([]);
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
