import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { androidBackendModules } from "../drivers/android/index.js";
import { binaries } from "../drivers/android/testing.js";
import { iosBackendModules } from "../drivers/ios/index.js";
import { BackendRejectedError } from "../driver-api/index.js";
import { testBackendModule } from "../drivers/platform/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeHostInfo } from "../ports/host/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeNpmCli } from "../ports/service/index.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import { queryState } from "./test-main-state.js";
import { start, stopDaemons } from "./test-main.js";
import { temporaryDirectories } from "./test-server.js";

afterEach(stopDaemons);
afterEach(() => {
  vi.unstubAllEnvs();
});

const AGENT = {
  manageEventSubscription: () => undefined,
  principal: "agent",
  role: "agent",
  via: "socket",
} as const;
const ADMIN = {
  manageEventSubscription: () => undefined,
  principal: "operator",
  role: "admin",
  via: "socket",
} as const;

// why: B9 (ADR 0131): a maintainer adds a backend with a folder and its lines in the registration lists, and it leases a device. Here the folder is `testBackendModule` and the lines are one more entry in the module list the worker is started over; nothing else of the daemon is edited.
describe("a worker over a module list with one backend more than the build's", () => {
  async function android() {
    const dataDirectory = await mkdtemp(join(tmpdir(), "simlock-platform-backends-"));
    temporaryDirectories.push(dataDirectory);
    const filesystem = new MemoryFilesystem();
    vi.stubEnv("ANDROID_HOME", "/android-sdk");
    vi.stubEnv("SIMLOCK_DRIVERS_MODULE", undefined as unknown as string);
    for (const binary of Object.values(binaries)) {
      await filesystem.mkdirp(dirname(binary));
      await filesystem.writeFileAtomic(binary, "binary");
    }
    await filesystem.mkdirp(dataDirectory);
    // why: Simlock's own adb server is a live one the worker adopts, so no process is started.
    await filesystem.writeFileAtomic(
      join(dataDirectory, "adb-server.json"),
      JSON.stringify({ pid: 4242, port: 5038, startedAt: 1 }),
    );
    const probe = testBackendModule({
      clock: new FakeClock(0),
      componentPrefix: "probe-",
      fake: {
        availableOsVersions: ["34"],
        knownModels: ["Pixel 7"],
        modelClasses: { "Pixel 7": "phone" },
      },
      id: "probe",
      platform: "android",
    });
    const launch = () =>
      start({
        backendModules: [...androidBackendModules, probe],
        configOverrides: { android: { virtualDevices: ["probe"] } },
        dataDirectory,
        deviceDataTables: undefined,
        drivers: undefined,
        filesystem,
        hostInfo: new FakeHostInfo({ arch: "arm64", os: "Linux", osVersion: "6.8" }),
        hostPlatform: "linux",
        npm: new FakeNpmCli(),
        processRunner: new ScriptedProcessRunner([
          {
            match: { args: ["devices"], command: binaries.adb },
            result: { code: 0, stderr: "", stdout: "List of devices attached\n" },
          },
        ]),
        processSupervisor: new FakeProcessSupervisor([4242]),
        tcpProbe: new FakeTcpProbe([5038]),
        workerLockPath: join(dataDirectory, "worker.lock"),
      });
    return { dataDirectory, launch, probe };
  }

  it("leases a device of the added backend, reads it back from the backend's own table after a restart, and releases it", async () => {
    const { dataDirectory, launch, probe } = await android();
    const first = await launch();
    const request = { model: "Pixel 7", osVersion: "34", platform: "android", requesterId: "a" };

    const grant = (await first.daemon.dispatch("lease.request", request, AGENT)) as {
      readonly device: { readonly id: string; readonly spec: { readonly backend?: string } };
      readonly lease: { readonly id: string };
    };

    expect(grant.device.spec.backend).toBe("probe");
    expect(probe.started.running).toBeGreaterThan(0);
    const status = (await first.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(status.devices.find((device) => device.id === grant.device.id)?.state).toBe("leased");
    // why: the component the leased device's backend serves counts that device, as the removal check reads it.
    const components = (await first.daemon.dispatch("component.list", {}, ADMIN)) as {
      readonly components: readonly { readonly devices: number; readonly version: string }[];
    };
    expect(components.components).toEqual([expect.objectContaining({ devices: 1, version: "34" })]);
    const installed = await first.daemon.dispatch(
      "component.install",
      { platform: "android", version: "probe-35" },
      ADMIN,
    );
    expect(installed).toMatchObject({ component: "probe-35", outcome: "installed" });
    const stored = await tableRows(dataDirectory, "probe_test_device_data");
    expect(stored).toEqual([
      { device_id: grant.device.id, serial: expect.stringMatching(/^fake-android-/) },
    ]);

    await first.daemon.stop();
    const second = await launch();
    const after = (await second.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(after.devices.map((device) => device.id)).toContain(grant.device.id);
    // why: the registry loaded the device by reading the backend's own table, so the row is the one written before the stop, whole.
    expect(await tableRows(dataDirectory, "probe_test_device_data")).toEqual(stored);
    await second.daemon.dispatch("lease.release", { leaseId: grant.lease.id }, AGENT);
    const released = (await second.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(released.devices.find((device) => device.id === grant.device.id)?.state).not.toBe(
      "leased",
    );
  });
});

// why: B7 case 2 and B9 case 2 (ADR 0131): the same worker, on a Mac, over the iOS modules the build has plus one test backend that rejects, and one that runs.
describe("a worker on a Mac over the build's iOS backends and test backends of its own", () => {
  async function mac(
    listed: readonly string[],
    tags: readonly string[] = [],
    again?: {
      readonly dataDirectory: string;
      readonly probe: ReturnType<typeof testBackendModule>;
    },
  ) {
    const dataDirectory =
      again?.dataDirectory ?? (await mkdtemp(join(tmpdir(), "simlock-platform-backends-ios-")));
    if (again === undefined) temporaryDirectories.push(dataDirectory);
    const clock = new FakeClock(0);
    const probe =
      again?.probe ??
      testBackendModule({
        clock,
        fake: {
          availableOsVersions: ["18.4"],
          knownModels: ["iPhone 16"],
          modelClasses: { "iPhone 16": "phone" },
        },
        id: "probe",
        platform: "ios",
      });
    const down = testBackendModule({
      clock,
      engineDown: () =>
        new BackendRejectedError("engine-unreachable", "the engine does not answer"),
      id: "down",
      platform: "ios",
    });
    const started = await start({
      backendModules: [...iosBackendModules, probe, down],
      configOverrides: { ios: { virtualDevices: [...listed] }, tags: [...tags] },
      dataDirectory,
      deviceDataTables: undefined,
      drivers: undefined,
      filesystem: new MemoryFilesystem(),
      hostInfo: new FakeHostInfo({ arch: "arm64", os: "Darwin", osVersion: "26.0" }),
      hostPlatform: "darwin",
      npm: new FakeNpmCli(),
      processRunner: new ScriptedProcessRunner([]),
      processSupervisor: new FakeProcessSupervisor(),
      tcpProbe: new FakeTcpProbe(),
      workerLockPath: join(dataDirectory, "worker.lock"),
    });
    return { ...started, dataDirectory, probe };
  }

  it("leases a device of a test backend listed in ios.virtualDevices, with no edit to shared code, reads it back from the backend's own table after a restart, and releases it", async () => {
    const first = await mac(["probe"]);
    const request = { model: "iPhone 16", osVersion: "18.4", platform: "ios", requesterId: "a" };

    const grant = (await first.daemon.dispatch("lease.request", request, AGENT)) as {
      readonly device: { readonly id: string; readonly spec: { readonly backend?: string } };
      readonly lease: { readonly id: string };
    };

    expect(grant.device.spec.backend).toBe("probe");
    expect(first.probe.started.running).toBeGreaterThan(0);
    const catalog = (await first.daemon.dispatch("catalog.get", { platform: "ios" }, AGENT)) as {
      readonly platforms: readonly { readonly platform: string; readonly virtualTags?: string[] }[];
    };
    expect(catalog.platforms.find((entry) => entry.platform === "ios")?.virtualTags).toContain(
      "probe",
    );
    const status = (await first.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(status.devices.find((device) => device.id === grant.device.id)?.state).toBe("leased");
    const stored = await tableRows(first.dataDirectory, "probe_test_device_data");
    expect(stored).toEqual([
      { device_id: grant.device.id, serial: expect.stringMatching(/^fake-ios-/) },
    ]);

    await first.daemon.stop();
    const second = await mac(["probe"], [], first);
    const after = (await second.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(after.devices.map((device) => device.id)).toContain(grant.device.id);
    // why: the registry loaded the device by reading the backend's own table, so the row is the one written before the stop, whole.
    expect(await tableRows(first.dataDirectory, "probe_test_device_data")).toEqual(stored);
    await second.daemon.dispatch("lease.release", { leaseId: grant.lease.id }, AGENT);
    const released = (await second.daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly devices: readonly { readonly id: string; readonly state: string }[];
    };
    expect(released.devices.find((device) => device.id === grant.device.id)?.state).not.toBe(
      "leased",
    );
  });

  it("shows a tag that is the id of a running simulator backend on its devices only, never as a capability of the worker, and an ordinary tag beside it as one", async () => {
    const { daemon } = await mac(["probe"], ["probe", "lab"]);

    const status = (await daemon.dispatch("status.get", {}, ADMIN)) as {
      readonly capabilities: readonly { readonly name: string; readonly state: string }[];
    };

    expect(status.capabilities.filter((entry) => ["probe", "lab"].includes(entry.name))).toEqual([
      { name: "lab", state: "available" },
    ]);
  });

  it("tells the bus once, as driver.backend-rejected with platform ios, of a listed backend that will not start, and goes on with the one beside it", async () => {
    const { daemon } = await mac(["down", "probe"]);

    const grant = (await daemon.dispatch(
      "lease.request",
      { model: "iPhone 16", osVersion: "18.4", platform: "ios", requesterId: "a" },
      AGENT,
    )) as { readonly device: { readonly spec: { readonly backend?: string } } };
    const replay = (await daemon.dispatch("events.replay", { sinceTs: 0 }, ADMIN)) as readonly {
      readonly event: string;
      readonly payload: unknown;
    }[];

    expect(grant.device.spec.backend).toBe("probe");
    expect(replay.filter((event) => event.event === "driver.backend-rejected")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          backend: "down",
          platform: "ios",
          reason: "engine-unreachable",
        }),
      }),
    ]);
  });
});

async function tableRows(dataDirectory: string, table: string): Promise<readonly unknown[]> {
  return queryState(dataDirectory, `SELECT * FROM ${table}`);
}
