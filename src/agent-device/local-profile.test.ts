import { hostFakes } from "../test-support/host-fakes.js";
import { mkdtemp } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  freeLoopbackPort,
  startOnFreePort,
  startUnlessPortLost,
} from "../test-support/loopback-port.js";
import { FakeDriver } from "../driver-api/testing.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import { startDaemon, type StartDaemonOptions } from "../daemon/main.js";
import type { DaemonServer } from "../daemon/server.js";
import { FakeClock } from "../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink, NoopLogger } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { seedTokensDatabase } from "../auth/testing.js";
import { createModuleHost } from "../modules/index.js";
import { fakeModuleTokens, fakeWorkerContext } from "../modules/testing.js";
import { removeDirectory } from "../test-support/remove-directory.js";
import { agentDeviceModuleWith, FakeAgentDevice } from "./testing.js";

const runningDaemons: DaemonServer[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(runningDaemons.splice(0).map((daemon) => daemon.stop("test")));
  await Promise.all(temporaryDirectories.splice(0).map((path) => removeDirectory(path)));
});

const LABEL = "agent-device on this Mac";
const adminSession = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "admin",
  role: "admin",
} as const;

interface Rig {
  readonly daemon: DaemonServer;
  readonly filesystem: MemoryFilesystem;
  readonly logs: MemoryLogSink;
  readonly profilePath: string;
  readonly port: number;
  readonly restart: (options?: Switches & { readonly anotherPort?: true }) => Promise<Rig>;
}

interface Switches {
  readonly http?: boolean;
  readonly agentDevice?: boolean;
  readonly role?: "gateway";
  readonly defaults?: "standalone" | "joined";
}

interface LaunchOptions extends Switches {
  readonly refuseWrite?: boolean;
  readonly host?: string;
  readonly seed?: Parameters<typeof seedTokensDatabase>[1];
  readonly port?: number;
  readonly resume?: {
    readonly directory: string;
    readonly filesystem: MemoryFilesystem;
    readonly driver?: FakeDriver;
  };
}

async function dataDirectoryFor(
  options: LaunchOptions,
): Promise<{ directory: string; filesystem: MemoryFilesystem; driver?: FakeDriver }> {
  if (options.resume !== undefined) return options.resume;
  const directory = await mkdtemp(join(tmpdir(), "simlock-local-profile-"));
  temporaryDirectories.push(directory);
  await seedTokensDatabase(directory, options.seed ?? []);
  return { directory, filesystem: new MemoryFilesystem() };
}

// why: a simulator outlives a daemon restart; state.db names the devices this driver made.
function fakeIosDriver(clock: FakeClock): FakeDriver {
  return new FakeDriver({
    availableOsVersions: ["26.5"],
    clock,
    defaultModels: { phone: ["iPhone 16"] },
    knownModels: ["iPhone 16"],
    modelClasses: { "iPhone 16": "phone" },
    platform: "ios",
  });
}

// why: a lease outlives a daemon restart and keeps its device, and the default limits follow the host's memory, so a small CI runner would queue the restart test's third allocate.
const roomForLeases = { strategy: "fixed", config: { maxRunning: 10 } } as const;

async function launch(options: LaunchOptions = {}): Promise<Rig> {
  const host = options.host ?? "127.0.0.1";
  const { directory, filesystem, driver: resumed } = await dataDirectoryFor(options);
  const clock = new FakeClock(1_000);
  const driver = resumed ?? fakeIosDriver(clock);
  if (options.refuseWrite === true) {
    filesystem.defineFailure(join(directory, "agent-device-profile.json"), "EACCES");
  }
  // why: each attempt logs into its own sink, so a start that lost its port leaves no line in the rig's logs.
  const start = async (port: number) => {
    const logs = new MemoryLogSink();
    const starting = startDaemon({
      ...hostFakes(),
      clock,
      configOverrides:
        options.defaults === undefined
          ? {
              capabilities: { "agent-device": { enabled: options.agentDevice ?? true } },
              capacity: roomForLeases,
              http: { enabled: options.http ?? true, host, port },
            }
          : {
              capabilities: { "agent-device": { command: "fake-agent-device" } },
              capacity: roomForLeases,
              ...(options.defaults === "joined"
                ? {
                    gateway: {
                      token: "slk_join",
                      url: `ws://127.0.0.1:${String(await freeLoopbackPort())}`,
                    },
                  }
                : {}),
              http: { port },
            },
      ...(options.role === undefined ? {} : { role: options.role }),
      dataDirectory: directory,
      deviceDataTables: fakeDeviceDataTables,
      drivers: [driver],
      filesystem,
      logger: new JsonLinesLogger({ clock, level: "debug", sink: logs }),
      optionalModules: [agentDeviceModuleWith({ upstream: new FakeAgentDevice() })],
      version: "1.2.3",
    } as StartDaemonOptions);
    return { daemon: await startUnlessPortLost(logs, starting), logs };
  };
  const { port, started } =
    options.port === undefined
      ? await startOnFreePort(start)
      : { port: options.port, started: await start(options.port) };
  const { daemon, logs } = started;
  runningDaemons.push(daemon);
  return {
    daemon,
    filesystem,
    logs,
    port,
    profilePath: join(directory, "agent-device-profile.json"),
    restart: async (restartOptions = {}) => {
      await daemon.stop("test");
      return launch({
        host,
        ...restartOptions,
        // why: a start with no port picks a free one, and retries on another when it is taken.
        ...(restartOptions.anotherPort === true ? {} : { port }),
        resume: { directory, driver, filesystem },
      });
    },
  };
}

async function tokens(rig: Rig) {
  return (await rig.daemon.dispatch("token.list", {}, adminSession)).tokens;
}

function allocateWith(rig: Rig, secret: string, n: number): Promise<Response> {
  return fetch(`http://127.0.0.1:${rig.port}/v1/agent-device/rpc`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "agent_device.lease.allocate",
      params: {
        clientId: "c",
        leaseId: n.toString(16).padStart(32, "0"),
        leaseProvider: "proxy",
        platform: "ios",
        runId: "r",
        ttlMs: 120_000,
      },
    }),
    headers: {
      authorization: `Bearer ${secret}`,
      connection: "close",
      "content-type": "application/json",
    },
    method: "POST",
  });
}

function listens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

// why: holds the profile write open so a test can look at the HTTP port while the profile is not yet on disk.
class HoldingFilesystem extends MemoryFilesystem {
  readonly reached: Promise<void>;
  release: () => void = () => undefined;
  private markReached: () => void = () => undefined;
  private readonly released = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  constructor() {
    super();
    this.reached = new Promise((resolve) => {
      this.markReached = resolve;
    });
  }

  override async writeFileAtomic(
    ...args: Parameters<MemoryFilesystem["writeFileAtomic"]>
  ): Promise<void> {
    if (args[0].endsWith("agent-device-profile.json")) {
      this.markReached();
      await this.released;
    }
    return super.writeFileAtomic(...args);
  }

  override async writeFileExclusive(
    ...args: Parameters<MemoryFilesystem["writeFileExclusive"]>
  ): Promise<void> {
    if (args[0].endsWith("agent-device-profile.json")) {
      this.markReached();
      await this.released;
    }
    return super.writeFileExclusive(...args);
  }
}

describe("the local agent-device profile", () => {
  it("is on disk before the HTTP listener accepts a connection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock-local-profile-"));
    temporaryDirectories.push(directory);
    await seedTokensDatabase(directory, []);
    const filesystem = new HoldingFilesystem();
    const port = await freeLoopbackPort();

    const starting = launch({ port, resume: { directory, filesystem } });
    await filesystem.reached;
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await listens(port), "HTTP listens while the profile is still being written").toBe(
        false,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    filesystem.release();
    const rig = await starting;

    expect(await filesystem.readFile(rig.profilePath)).toContain("daemonAuthToken");
    expect(await listens(port)).toBe(true);
  });

  it("is written with the contract keys, and its token leases for a local agent", async () => {
    const rig = await launch({ seed: [["tok_operator", "slk_operator", "operator", LABEL]] });

    const text = await rig.filesystem.readFile(rig.profilePath);
    const profile = JSON.parse(text) as Record<string, string>;
    expect((await rig.filesystem.stat(rig.profilePath)).mode).toBe(0o600);
    expect(Object.keys(profile)).toEqual([
      "clientId",
      "daemonAuthToken",
      "daemonBaseUrl",
      "daemonTransport",
      "leaseProvider",
      "runId",
      "sessionIsolation",
      "tenant",
    ]);
    expect(text).toBe(`${JSON.stringify(profile, null, 2)}\n`);
    expect(profile).toMatchObject({
      clientId: "a51a51a51a51a51a",
      daemonBaseUrl: `http://127.0.0.1:${rig.port}/v1/agent-device`,
      daemonTransport: "http",
      leaseProvider: "proxy",
      runId: "simlock-local",
      sessionIsolation: "tenant",
      tenant: "local",
    });
    const labelled = (await tokens(rig)).filter((token) => token.label === LABEL);
    expect(labelled).toHaveLength(1);
    expect(labelled[0]?.role).toBe("agent");
    expect(labelled[0]?.id).not.toBe("tok_operator");

    const response = await allocateWith(rig, profile.daemonAuthToken ?? "", 1);
    expect(((await response.json()) as { result: unknown }).result).toMatchObject({ ok: true });
    const leases = (await rig.daemon.dispatch(
      "list.get",
      { kind: "leases" },
      adminSession,
    )) as never as {
      ownerId: string;
    }[];
    expect(leases.map((lease) => lease.ownerId)).toEqual([labelled[0]?.id]);

    const bases = [
      ["0.0.0.0", "http://127.0.0.1"],
      ["::", "http://127.0.0.1"],
      ["::1", "http://[::1]"],
    ] as const;
    for (const [host, origin] of bases) {
      const other = await launch({ host });
      const written = JSON.parse(await other.filesystem.readFile(other.profilePath)) as {
        daemonBaseUrl: string;
      };
      expect(written.daemonBaseUrl, host).toBe(`${origin}:${other.port}/v1/agent-device`);
    }
  });

  it("names a listen address that is no wildcard as it is", async () => {
    // why: the module host alone, because a daemon cannot listen on an address the test machine does not have.
    const { ctx } = await fakeWorkerContext("agent-device", {});
    const definition = agentDeviceModuleWith({ upstream: new FakeAgentDevice() });
    const host = await createModuleHost({
      config: {
        ...ctx.daemonConfig,
        capabilities: { "agent-device": { command: "fake-agent-device", enabled: true } },
        http: { ...ctx.daemonConfig.http, enabled: true, host: "192.0.2.20", port: 4701 },
      },
      context: ctx,
      definitions: [definition],
      logger: new NoopLogger(),
      role: "worker",
      tokens: fakeModuleTokens(),
    });

    await ctx.filesystem.mkdirp(ctx.dataDirectory);
    await host.prepareLocalProfiles();

    const path = join(ctx.dataDirectory, "agent-device-profile.json");
    expect(JSON.parse(await ctx.filesystem.readFile(path))).toMatchObject({
      daemonBaseUrl: "http://192.0.2.20:4701/v1/agent-device",
    });
  });

  it("keeps the profile across a restart, and replaces a token that no longer verifies, announcing none of the tokens the daemon makes or removes itself", async () => {
    const readProfile = async (rig: Rig) => {
      const text = await rig.filesystem.readFile(rig.profilePath);
      return {
        profile: JSON.parse(text) as { daemonAuthToken: string; daemonBaseUrl: string },
        text,
      };
    };
    const labelledIds = async (rig: Rig) =>
      (await tokens(rig)).filter((token) => token.label === LABEL).map((token) => token.id);

    const first = await launch();
    const before = await readProfile(first);
    const [tokenId] = await labelledIds(first);
    await first.daemon.dispatch("token.create", { label: LABEL, role: "operator" }, adminSession);
    expect(await labelledIds(first)).toHaveLength(2);

    const identity = (await first.filesystem.stat(first.profilePath)).identity;
    const same = await first.restart();
    expect((await readProfile(same)).text).toBe(before.text);
    expect((await same.filesystem.stat(same.profilePath)).identity).toBe(identity);
    expect(await labelledIds(same)).toEqual([tokenId]);

    const moved = await same.restart({ anotherPort: true });
    const after = await readProfile(moved);
    expect(after.profile.daemonBaseUrl).toBe(`http://127.0.0.1:${moved.port}/v1/agent-device`);
    expect(after.profile.daemonAuthToken).toBe(before.profile.daemonAuthToken);
    expect(await labelledIds(moved)).toEqual([tokenId]);

    const breakers: [string, (rig: Rig) => Promise<void>][] = [
      [
        "revoked",
        async (rig) => {
          await rig.daemon.dispatch("token.revoke", { id: tokenId ?? "" }, adminSession);
        },
      ],
      ["deleted", (rig) => rig.filesystem.rm(rig.profilePath)],
      ["not JSON", (rig) => rig.filesystem.writeFileAtomic(rig.profilePath, "not json")],
      [
        "unlabelled",
        async (rig) => {
          const made = await rig.daemon.dispatch("token.create", { role: "agent" }, adminSession);
          await rig.filesystem.writeFileAtomic(
            rig.profilePath,
            JSON.stringify({ daemonAuthToken: made.secret }),
          );
        },
      ],
    ];
    let current = moved;
    for (const [index, [name, breakIt]] of breakers.entries()) {
      const lastToken = (await readProfile(current)).profile.daemonAuthToken;
      await current.daemon.dispatch("token.create", { label: LABEL, role: "agent" }, adminSession);
      await breakIt(current);
      current = await current.restart();
      const replaced = await readProfile(current);
      const ids = await labelledIds(current);
      expect(ids, name).toHaveLength(1);
      expect(replaced.profile.daemonAuthToken, name).not.toBe(lastToken);
      expect(ids[0], name).not.toBe(tokenId);
      expect(
        (await allocateWith(current, replaced.profile.daemonAuthToken, 2 + index)).status,
        name,
      ).toBe(200);
      const announced = (await current.daemon.dispatch(
        "events.replay",
        {},
        adminSession,
      )) as never as { event: string }[];
      const names = announced.map(({ event }) => event);
      expect(names, name).toContain("daemon.started");
      expect(
        names.filter((event) => event.startsWith("token.")),
        name,
      ).toEqual([]);
    }
    // why: the test restarts the worker ten times and a start takes about 2 s on a Windows runner, which ran past the 20 s default.
  }, 60_000);

  it("is withdrawn where it does not apply: HTTP off, agent-device off, a gateway", async () => {
    const withdrawals: [string, Switches][] = [
      ["HTTP off", { http: false }],
      ["agent-device off", { agentDevice: false }],
    ];
    for (const [name, off] of withdrawals) {
      const on = await launch();
      expect(await on.filesystem.exists(on.profilePath), name).toBe(true);

      const withdrawn = await on.restart(off);

      expect(await withdrawn.filesystem.exists(withdrawn.profilePath), name).toBe(false);
      expect(
        (await tokens(withdrawn)).filter((token) => token.label === LABEL),
        name,
      ).toEqual([]);
    }

    const gateway = await launch({ role: "gateway" });
    expect(await gateway.filesystem.exists(gateway.profilePath)).toBe(false);
  });

  it("does not stop the worker when the profile cannot be written, and logs one warning", async () => {
    const rig = await launch({ refuseWrite: true });

    const warnings = rig.logs.records.filter((record) =>
      record.message.startsWith("Could not prepare"),
    );
    expect(warnings.map((record) => [record.level, record.message])).toEqual([
      [
        "warn",
        `Could not prepare the agent-device profile: Injected EACCES failure: ${rig.profilePath}`,
      ],
    ]);
    const made = await rig.daemon.dispatch("token.create", { role: "agent" }, adminSession);
    expect((await allocateWith(rig, made.secret, 1)).status).toBe(200);
  });

  it("is written and served by a standalone worker on its defaults, and not by a joined one", async () => {
    const standalone = await launch({ defaults: "standalone" });
    const config = await standalone.daemon.dispatch("config.get", {}, adminSession);
    expect(config.http.enabled).toBe(true);
    expect(config.capabilities["agent-device"]?.enabled).toBe(true);
    const profile = JSON.parse(await standalone.filesystem.readFile(standalone.profilePath)) as {
      daemonAuthToken: string;
    };
    const health = await fetch(`http://127.0.0.1:${standalone.port}/v1/agent-device/health`, {
      headers: { authorization: `Bearer ${profile.daemonAuthToken}`, connection: "close" },
    });
    const joined = await launch({ defaults: "joined" });

    expect(health.status).toBe(200);
    expect(await listens(joined.port)).toBe(false);
    expect(await joined.filesystem.exists(joined.profilePath)).toBe(false);
    expect((await joined.daemon.dispatch("status.get", {}, adminSession)).capabilities).toEqual([
      { name: "agent-device", state: "off" },
    ]);
  });
});
