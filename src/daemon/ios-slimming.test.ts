import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DispatchSession } from "../dispatch/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock, SystemClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import {
  fakeSimslim,
  SIMSLIM_PROGRAM,
  type SimslimRigOptions,
  SIMSLIM_VERSION,
} from "../simslim/testing.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { start } from "./test-main.js";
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
        remedy: "allow or reinstall simslim, then restart the daemon",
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
