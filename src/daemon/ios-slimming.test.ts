import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DAEMON_PROTOCOL_VERSION } from "../daemon-protocol/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { SimctlHost } from "../drivers/ios/testing.js";
import { FakeClock, SystemClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import type { ProcessHandle, ProcessRunner } from "../ports/process/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import {
  fakeSimslim,
  FakeSimslim,
  isSimslim,
  SIMSLIM_PROGRAM,
  type SimslimRigOptions,
  SIMSLIM_VERSION,
} from "../simslim/testing.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { entryStop } from "./entry-support.js";
import { connectRetrying, start } from "./test-main.js";
import { stopTestDaemons, temporaryDirectories } from "./test-server.js";

const admin: DispatchSession = {
  manageEventSubscription: () => undefined,
  principal: "operator",
  role: "admin",
  via: "socket",
};
const phone = { model: "iPhone 16", noWait: true, osVersion: "26.5", platform: "ios" } as const;

afterEach(stopTestDaemons);

function iosDriver(clock: FakeClock | SystemClock, model = "iPhone 16"): FakeDriver {
  return new FakeDriver({
    availableOsVersions: ["26.5"],
    clock,
    knownModels: [model],
    modelRuntimes: { [model]: ["26.5"] },
    platform: "ios",
    slimmableOsVersions: ["26.5"],
  });
}

function madeDevices(driver: FakeDriver): number {
  return driver.calls.filter(({ operation }) => ["makeReady", "provision"].includes(operation))
    .length;
}

/** why: the mode the driver was last asked to boot in, which the lease's own answer does not name. */
function lastBootMode(driver: FakeDriver): unknown {
  const boot = driver.calls.findLast(({ operation }) => operation === "makeReady");
  return (boot?.arguments[1] as { readonly mode?: unknown } | undefined)?.mode;
}

const RESTART = "Allow or reinstall it, then restart the daemon.";
const noSlim: readonly {
  readonly name: string;
  readonly rig: SimslimRigOptions;
  readonly why: string;
}[] = [
  { name: "is missing", rig: { missing: true }, why: `${SIMSLIM_PROGRAM} is missing` },
  {
    name: "may not be executed",
    rig: { faults: { version: "not-executable" } },
    why: "it may not be executed",
  },
  {
    name: "hangs",
    rig: { faults: { version: "hangs" } },
    why: "it did not answer `version` within 10 s",
  },
  {
    name: "is of another version",
    rig: { faults: { version: { code: 0, stderr: "", stdout: "simslim 0.17.0\n" } } },
    why: `it is version 0.17.0, and this Simlock works with ${SIMSLIM_VERSION}`,
  },
];

describe("a worker whose simslim cannot run", () => {
  it.each(noSlim)(
    "starts, refuses every way to ask for a slim simulator before it makes one, says why and serves full ones, when simslim $name",
    async ({ rig, why }) => {
      const directory = await mkdtemp(join(tmpdir(), "simlock-ios-slimming-"));
      temporaryDirectories.push(directory);
      const filesystem = new MemoryFilesystem();
      const clock = new FakeClock(1_000);
      const driver = iosDriver(clock);
      const home = { clock, dataDirectory: directory, drivers: [driver], filesystem };

      const before = await start({ ...home, simslim: fakeSimslim({ clock }).simslim });
      const saved = await before.daemon.dispatch(
        "lease.request",
        { ...phone, mode: "slim" },
        admin,
      );
      await before.daemon.dispatch(
        "baseline.save",
        { leaseId: saved.lease.id, name: "checkout" },
        admin,
      );
      await before.daemon.stop("test");
      const made = madeDevices(driver);

      const started = start({
        ...home,
        configOverrides: {
          ios: { defaultMode: "slim" },
          warmPool: {
            enabled: true,
            targets: [
              { count: 1, mode: "slim", model: "iPhone 16", osVersion: "26.5", platform: "ios" },
            ],
          },
        },
        simslim: fakeSimslim({ clock, ...rig }).simslim,
      });
      await advanceUntil(clock, started, { stepMs: 1_000, withinMs: 60_000 });
      const { daemon } = await started;

      const asks = [
        { ...phone, mode: "slim" as const },
        phone,
        { baseline: "checkout", noWait: true, platform: "ios" as const },
      ];
      for (const ask of asks) {
        const refusal: unknown = await daemon.dispatch("lease.request", ask, admin).then(
          () => "granted",
          (error: unknown) => error,
        );
        expect(refusal, JSON.stringify(ask)).toMatchObject({
          code: "MODE_UNAVAILABLE",
          details: { mode: "slim", platform: "ios", served: ["full"] },
          message: expect.stringContaining(
            `This worker cannot serve slim iOS simulators: simslim could not run (${why}). Run \`simlock doctor\``,
          ),
        });
        expect(String(refusal)).not.toContain("ios.modes");
      }

      const { findings } = await daemon.dispatch("doctor.run", {}, admin);
      expect(findings).toContainEqual({
        code: "simslim-unavailable",
        kind: "driver-advisory",
        message: `iOS leases cannot be slim: simslim could not run (${why}). ${RESTART}`,
        platform: "ios",
      });
      expect(findings).toContainEqual({
        kind: "warm-pool-target-unreachable",
        message: `iPhone 16 / 26.5 / slim cannot be met: this worker cannot serve slim iOS simulators, because simslim could not run (${why})`,
        platform: "ios",
        reason: "mode-unavailable",
        remedy:
          "do what the simslim-unavailable warning says, or remove the target from warmPool.targets",
        target: "iPhone 16 / 26.5 / slim",
      });
      expect(JSON.stringify(findings)).not.toContain("ios.modes");
      expect(madeDevices(driver)).toBe(made);

      const { platforms } = await daemon.dispatch("catalog.get", { platform: "ios" }, admin);
      expect(platforms).toMatchObject([{ modes: ["full"] }]);

      await daemon.dispatch("lease.request", { ...phone, mode: "full" }, admin);
      expect(lastBootMode(driver)).toBe("full");
    },
  );

  it("serves no iOS simulator when ios.modes lists only slim, names simslim for both modes and keeps slim in its catalog", async () => {
    const clock = new FakeClock(1_000);
    const driver = iosDriver(clock);
    const { daemon } = await start({
      clock,
      configOverrides: { ios: { modes: ["slim"] } },
      drivers: [driver],
      simslim: fakeSimslim({ clock, missing: true }).simslim,
    });

    for (const mode of ["slim", "full"] as const) {
      const refusal: unknown = await daemon
        .dispatch("lease.request", { ...phone, mode }, admin)
        .catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        code: "MODE_UNAVAILABLE",
        details: { mode, platform: "ios", served: [] },
        message: expect.stringContaining("simslim could not run"),
      });
      expect(String(refusal)).not.toContain("--mode");
    }
    const { platforms } = await daemon.dispatch("catalog.get", { platform: "ios" }, admin);
    expect(platforms).toMatchObject([{ defaultMode: "slim", modes: ["slim"] }]);
    expect(madeDevices(driver)).toBe(0);
  });

  it("is a Mac that serves slim: its own simslim is started from the package, and doctor names it even when the iOS driver was refused", async () => {
    const doctorOn = async (
      hostPlatform: NodeJS.Platform,
      modes: readonly ("slim" | "full")[],
    ): Promise<string[]> => {
      // why: a root that holds files nobody marked is one the iOS driver refuses.
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/devices/somebody-elses");
      const { daemon } = await start({
        configOverrides: { drivers: { ios: { deviceRoot: "/devices" } }, ios: { modes } },
        drivers: undefined,
        filesystem,
        hostPlatform,
      });
      const { findings } = await daemon.dispatch("doctor.run", {}, admin);
      return findings.flatMap((finding) =>
        finding.kind === "driver-advisory" && finding.code === "simslim-unavailable"
          ? [finding.message]
          : [],
      );
    };

    expect(await doctorOn("darwin", ["slim", "full"])).toEqual([
      expect.stringMatching(/vendor.simslim.simslim-darwin-(arm64|amd64) is missing/),
    ]);
    expect(await doctorOn("darwin", ["full"])).toEqual([]);
    expect(await doctorOn("linux", ["slim", "full"])).toEqual([]);
  });
});

describe("a worker whose ios.slim names what simslim does not follow", () => {
  it("tells of an exclude name simslim keeps on and of an unknown except name, and still serves slim", async () => {
    const clock = new FakeClock(1_000);
    const driver = iosDriver(clock);
    const { daemon } = await start({
      clock,
      drivers: [driver],
      simslim: fakeSimslim({
        clock,
        settings: { except: ["nope"], exclude: ["com.apple.assistantd"] },
      }).simslim,
    });

    const { findings } = await daemon.dispatch("doctor.run", {}, admin);
    const messages = findings.flatMap((finding) =>
      finding.kind === "driver-advisory" ? [finding.message] : [],
    );
    expect(messages).toEqual([
      expect.stringContaining("ios.slim.exclude does not turn off com.apple.assistantd"),
      expect.stringContaining("ios.slim.except names nope"),
    ]);
    await daemon.dispatch("lease.request", { ...phone, mode: "slim" }, admin);
    expect(lastBootMode(driver)).toBe("slim");
  });
});

describe("a gateway with a worker whose simslim cannot run", () => {
  it.each([{ modes: ["slim", "full"] as const }, { modes: ["slim"] as const }])(
    "sends a slim lease to the worker whose simslim runs, when the other's ios.modes is $modes",
    async ({ modes }) => {
      const clock = new SystemClock();
      const fleet = await start({ clock, drivers: undefined, role: "gateway" });
      const join = async (label: string, broken: boolean) => {
        const { secret: token } = await fleet.daemon.dispatch(
          "token.create",
          { label, role: "worker" },
          admin,
        );
        const driver = iosDriver(clock);
        await start({
          clock,
          configOverrides: {
            capacity: { config: { maxRunning: 2 }, strategy: "fixed" },
            gateway: { label, token, url: `ws://127.0.0.1:${String(fleet.port)}` },
            ...(broken ? { ios: { modes } } : {}),
          },
          drivers: [driver],
          simslim: fakeSimslim({ clock, missing: broken }).simslim,
        });
        await vi.waitFor(
          async () => {
            const { workers } = await fleet.daemon.dispatch("worker.list", {}, admin);
            const worker = workers.find((entry) => entry.label === label);
            expect(worker?.capacity).toBeDefined();
            expect(worker?.catalog?.length).toBe(1);
          },
          { timeout: 10_000 },
        );
        return driver;
      };
      const broken = await join("broken", true);
      const working = await join("working", false);

      for (const requesterId of ["first", "second"]) {
        const { lease } = await fleet.daemon.dispatch(
          "lease.request",
          { ...phone, mode: "slim", requesterId },
          admin,
        );
        expect(lease.worker?.label).toBe("working");
      }
      expect(madeDevices(broken)).toBe(0);
      expect(madeDevices(working)).toBeGreaterThan(0);
    },
  );
});

/** why: the package's program, which this filesystem does not hold. */
class PackagedFilesystem extends MemoryFilesystem {
  override async exists(path: string): Promise<boolean> {
    return isSimslim(path) || (await super.exists(path));
  }
}

/** why: a Mac with simctl and the shipped simslim, over the daemon's own wiring: its iOS driver, its simslim and what the two are handed. */
class Mac implements ProcessRunner {
  readonly filesystem = new PackagedFilesystem();
  readonly simulators = new SimctlHost(
    this.filesystem,
    join(homedir(), "Library", "Developer", "CoreSimulator", "Devices"),
  );
  readonly simslim = new FakeSimslim(this.filesystem);
  /** why: awaited before a simulator is made, for a test that acts in the middle of a lease. */
  beforeCreate: (() => Promise<void>) | undefined;

  constructor() {
    this.simslim.stateOf = (udid) => this.simulators.stateOf(udid);
  }

  run(...[command, args, options]: Parameters<ProcessRunner["run"]>) {
    return this.spawn(command, args, options).wait();
  }

  spawn(...[command, args, options]: Parameters<ProcessRunner["spawn"]>): ProcessHandle {
    if (isSimslim(command)) return this.simslim.spawn(command, args, options);
    const hold = args.includes("create") ? this.beforeCreate : undefined;
    if (hold === undefined) return this.simulators.spawn(command, args);
    const made = hold().then(() => this.simulators.run(command, args));
    return { ...this.simulators.spawn("xcrun", ["simctl", "list"]), wait: () => made };
  }

  spawnStreaming(command: string, args: readonly string[]): never {
    return this.simulators.spawnStreaming(command, args);
  }
}

async function worker(
  mac: Mac,
  configOverrides: NonNullable<Parameters<typeof start>[0]>["configOverrides"] = {},
  over: Parameters<typeof start>[0] = {},
) {
  return start({
    ...hostFakes(),
    clock: new SystemClock(),
    configOverrides,
    deviceDataTables: undefined,
    drivers: undefined,
    filesystem: mac.filesystem,
    hostPlatform: "darwin",
    processRunner: mac,
    ...over,
  });
}

describe("a Mac worker over its own iOS driver", () => {
  it("slims a lease's simulator with the worker's ios.slim, in the driver's own device set", async () => {
    const mac = new Mac();
    const { daemon, directory } = await worker(mac, {
      ios: { slim: { except: ["store"], exclude: ["com.example.off"], keep: ["com.apple.apsd"] } },
    });

    const granted = await daemon.dispatch("lease.request", { ...phone, mode: "slim" }, admin);

    const udid = granted.device.address!;
    const lists = ["--except", "store", "--keep", "com.apple.apsd"];
    const set = ["--set", join(directory, "devices", "ios")];
    expect(granted.device.mode).toBe("slim");
    expect(mac.simslim.simulatorCalls).toEqual([
      [...set, "on", udid, "--no-boot", ...lists],
      [...set, "verify", udid, "--json", ...lists],
    ]);
    expect((await mac.simslim.services(udid)).get("com.example.off")).toBe(true);
  });

  // why: a home folder with a comma puts simslim's `--set` out of reach, and Xcode's own set needs none.
  const homeWithComma = async (): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), "simlock,comma-"));
    temporaryDirectories.push(directory);
    return directory;
  };

  it("refuses slim leases and names the setting to change when its device root has a comma", async () => {
    const mac = new Mac();
    const dataDirectory = await homeWithComma();
    const { daemon } = await worker(mac, {}, { dataDirectory });

    await expect(
      daemon.dispatch("lease.request", { ...phone, mode: "slim" }, admin),
    ).rejects.toMatchObject({ code: "MODE_UNAVAILABLE" });

    const { findings } = await daemon.dispatch("doctor.run", {}, admin);
    expect(findings).toContainEqual({
      code: "simslim-unavailable",
      kind: "driver-advisory",
      message:
        `iOS leases cannot be slim: simslim could not run (it cannot take the device root ${JSON.stringify(join(dataDirectory, "devices", "ios"))}, which has a comma or ends in a space). ` +
        "Set drivers.ios.deviceRoot to a path without one, then restart the daemon.",
      platform: "ios",
    });
  });

  it("slims in Xcode's own device set, naming no set to simslim, whatever Simlock's own folder is called", async () => {
    const mac = new Mac();
    const { daemon } = await worker(
      mac,
      { drivers: { ios: { deviceSet: "default" } } },
      { dataDirectory: await homeWithComma() },
    );

    const granted = await daemon.dispatch("lease.request", { ...phone, mode: "slim" }, admin);

    expect(granted.device.mode).toBe("slim");
    expect(mac.simslim.simulatorCalls).toEqual([
      ["on", granted.device.address, "--no-boot"],
      ["verify", granted.device.address, "--json"],
    ]);
  });

  it.each([{ needs: undefined }, { needs: ["push"] }])(
    "turns the services off for a lease that is granted while the daemon stops, when it needs $needs",
    async ({ needs }) => {
      const mac = new Mac();
      let goOn!: () => void;
      const released = new Promise<void>((resolve) => (goOn = resolve));
      const making = new Promise<void>((resolve) => {
        mac.beforeCreate = () => {
          resolve();
          return released;
        };
      });
      const { daemon } = await worker(mac);
      const asked = daemon.dispatch(
        "lease.request",
        { ...phone, mode: "slim", ...(needs === undefined ? {} : { needs }) },
        admin,
      );
      await making;

      const stopped = daemon.stop("test");
      // why: the stop has to pass every step before the one that waits for this lease.
      await new Promise((resolve) => setTimeout(resolve, 200));
      goOn();
      const granted = await asked;
      await stopped;

      expect(granted.device.mode).toBe("slim");
      const services = await mac.simslim.services(granted.device.address!);
      expect([...services.values()].filter(Boolean).length).toBeGreaterThan(100);
      expect(mac.simslim.simulatorCalls.map((args) => args[2])).toEqual(["on", "verify"]);
    },
  );
});

describe("a worker that stops before its simslim has answered", () => {
  it("stops at once, without waiting for simslim's limit, and leaves no simslim running", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock-simslim-stop-"));
    temporaryDirectories.push(directory);
    const clock = new FakeClock(1_000);
    const filesystem = new MemoryFilesystem();
    const socketPath = resolveDaemonSocketPath(directory);
    const { program, simslim } = fakeSimslim({ clock, faults: { version: "hangs" } });
    const started = start({ clock, dataDirectory: directory, filesystem, simslim, socketPath });

    const client = await connectRetrying(socketPath);
    const credential = await vi.waitFor(async () =>
      (await filesystem.readFile(join(directory, "admin.token"))).trim(),
    );
    await client.request("hello", {
      clientVersion: "test",
      credential,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
    });
    expect(program.running).toBe(1);
    expect((await client.request("daemon.stop", {})).ok).toBe(true);
    client.socket.end();
    // why: the clock never moves, so only the stop can end the start.
    await started;

    expect(program.running).toBe(0);
  });

  it.each([
    { moment: "while simslim starts", order: ["simslim ended", "exit"] },
    { moment: "just before simslim starts", order: ["exit", "simslim ended"] },
  ])(
    "leaves no simslim running when the process is told to end $moment, before the daemon is up",
    async ({ moment, order }) => {
      const clock = new FakeClock(1_000);
      const { program, simslim } = fakeSimslim({ clock, faults: { version: "hangs" } });
      await vi.waitFor(() => expect(program.running).toBe(1));
      const happened: string[] = [];
      const entry = entryStop(() => void happened.push("exit"));
      if (moment === "just before simslim starts") entry.stop();

      // why: the start goes on here, where a process would be gone, and the clock never moves, so only the signal can end simslim and so the start.
      await start({
        ...entry.hooks,
        clock,
        onSimslimStarted: (end) => {
          entry.hooks.onSimslimStarted(() => {
            happened.push("simslim ended");
            end();
          });
          entry.stop();
        },
        simslim,
      });

      expect(program.running).toBe(0);
      expect(happened).toEqual(order);
    },
  );

  it("leaves no simslim running when another daemon takes the socket first", async () => {
    const clock = new FakeClock(1_000);
    const { program, simslim } = fakeSimslim({ clock, faults: { version: "hangs" } });
    const memory = new MemoryIpcTransport();
    const endpoint = resolveDaemonSocketPath("/taken-while-composing");
    let running: number | undefined;

    await expect(
      start({
        clock,
        ipc: memory,
        // why: the first look at the endpoint finds nobody, so only the claim itself is lost.
        onSimslimStarted: () => {
          running = program.running;
          void memory.listen(endpoint, () => undefined);
        },
        simslim,
        socketPath: endpoint,
      }),
    ).rejects.toMatchObject({ name: "DaemonAlreadyRunningError" });

    expect(running).toBe(1);
    expect(program.running).toBe(0);
  });

  it("leaves no simslim running when the start fails", async () => {
    class ReadOnlyDisk extends MemoryFilesystem {
      override async writeFileAtomic(
        ...written: Parameters<MemoryFilesystem["writeFileAtomic"]>
      ): Promise<void> {
        if (written[0].endsWith("admin.token")) throw new Error("disk is read-only");
        return super.writeFileAtomic(...written);
      }
    }
    const clock = new FakeClock(1_000);
    const { program, simslim } = fakeSimslim({ clock, faults: { version: "hangs" } });

    await expect(start({ clock, filesystem: new ReadOnlyDisk(), simslim })).rejects.toThrow(
      "disk is read-only",
    );

    expect(program.running).toBe(0);
  });
});

describe("the warm pool of a worker whose simslim cannot run", () => {
  it("forgets the slim kind it learned while simslim ran, and boots nothing for it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "simlock-simslim-pool-"));
    temporaryDirectories.push(directory);
    const clock = new SystemClock();
    const filesystem = new MemoryFilesystem();
    const driver = iosDriver(clock);
    const run = async (missing: boolean) =>
      (
        await start({
          clock,
          configOverrides: { warmPool: { enabled: true } },
          dataDirectory: directory,
          drivers: [driver],
          filesystem,
          simslim: fakeSimslim({ clock, missing }).simslim,
        })
      ).daemon;
    const learned = async (daemon: Awaited<ReturnType<typeof run>>) =>
      (await daemon.dispatch("status.get", {}, admin)).warmPool?.targets;

    const before = await run(false);
    const { lease } = await before.dispatch("lease.request", { ...phone, mode: "slim" }, admin);
    await before.dispatch("lease.release", { leaseId: lease.id }, admin);
    await vi.waitFor(async () =>
      expect(await learned(before)).toMatchObject([{ mode: "slim", origin: "learned" }]),
    );
    await before.stop("test");
    const boots = () => driver.calls.filter(({ operation }) => operation === "makeReady").length;
    const booted = boots();

    const after = await run(true);

    await vi.waitFor(async () => expect(await learned(after)).toEqual([]));
    expect(boots()).toBe(booted);
  });
});
