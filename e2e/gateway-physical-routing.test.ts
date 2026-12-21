import { describe, expect, it } from "vitest";

import type { CliBackgroundHandle } from "./helpers/cli.js";
import type { FakeDriverPlatformScript, ScriptedPhysicalDevice } from "./fake-driver/types.js";
import {
  type CliResult,
  mintJoinToken,
  type TestEnv,
  waitFor,
  withDaemon,
  withHttpDaemon,
} from "./helpers/index.js";

const FAST = { timeout: 20_000 };
const EXIT_UNSERVABLE = 12;

const UDID = "00008110-001A2B3C4D5E";
const SERIAL = "R58M123ABC";

const IPHONE: ScriptedPhysicalDevice = {
  apps: ["com.example.app0"],
  class: "phone",
  ids: [UDID],
  model: "iPhone 15 Pro",
  osVersion: "18.4",
};
const PIXEL: ScriptedPhysicalDevice = {
  apps: ["com.example.mail"],
  class: "phone",
  ids: [SERIAL],
  model: "Pixel 9",
  osVersion: "34",
};

const IOS_BASE = {
  availableOsVersions: ["18.4"],
  defaultModels: { phone: ["iPhone 16"] },
  knownModels: ["iPhone 16", "iPhone 15 Pro"],
  modelClasses: { "iPhone 15 Pro": "phone", "iPhone 16": "phone" },
} as const;
const ANDROID_BASE = {
  availableOsVersions: ["34"],
  defaultModels: { phone: ["Pixel 9"] },
  knownModels: ["Pixel 9"],
  modelClasses: { "Pixel 9": "phone" },
} as const;

interface WorkerSpec {
  readonly label: string;
  readonly ios?: readonly ScriptedPhysicalDevice[];
  readonly android?: readonly ScriptedPhysicalDevice[];
  readonly iosScript?: FakeDriverPlatformScript;
  readonly config?: Record<string, unknown>;
}

interface Grant {
  readonly lease: { readonly id: string; readonly worker?: { readonly label?: string } };
  readonly device: {
    readonly id: string;
    readonly physical?: boolean;
    readonly driverDeviceId: string;
  };
}

interface Fleet {
  readonly gateway: TestEnv;
  readonly workers: Readonly<Record<string, TestEnv>>;
  readonly baseUrl: string;
}

async function startFleet(specs: readonly WorkerSpec[]): Promise<Fleet> {
  const { env: gateway, port } = await withHttpDaemon((port) => ({
    agentId: "fleet-agent",
    configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
    role: "gateway",
    driver: "none",
  }));

  const workers: Record<string, TestEnv> = {};
  let enrolled = 0;
  for (const spec of specs) {
    const worker = await withDaemon({
      configOverrides: {
        gateway: {
          label: spec.label,
          token: await mintJoinToken(gateway),
          url: `ws://127.0.0.1:${String(port)}`,
        },
        ...spec.config,
      },
      driverScript: {
        android: { ...ANDROID_BASE, physicalDevices: spec.android ?? [] },
        ios: { ...IOS_BASE, ...spec.iosScript, physicalDevices: spec.ios ?? [] },
      },
    });
    workers[spec.label] = worker;
    for (const [platform, devices] of [
      ["ios", spec.ios ?? []],
      ["android", spec.android ?? []],
    ] as const) {
      for (const device of devices) {
        const added = await worker.cli([
          "device",
          "add",
          "--platform",
          platform,
          device.ids[0] ?? "",
        ]);
        expect(added.code, added.stderr).toBe(0);
        enrolled += 1;
      }
    }
  }

  await waitFor(
    async () => {
      const listed = await gateway.cli(["worker", "list", "--json"]);
      if (listed.code !== 0) return false;
      const views = (
        listed.json as { workers: { label?: string; connection: string; catalog: unknown[] }[] }
      ).workers;
      return specs.every((spec) =>
        views.some(
          (view) =>
            view.label === spec.label && view.connection === "connected" && view.catalog.length > 0,
        ),
      );
    },
    { label: "every worker connected with its catalog", timeout: 30_000 },
  );
  await waitFor(
    async () => {
      const status = (await gateway.cli(["status", "--json"])).json as {
        devices?: { physical?: boolean }[];
      };
      return (status.devices ?? []).filter((device) => device.physical === true).length >= enrolled;
    },
    { label: "the gateway lists every enrolled device", timeout: 30_000 },
  );
  return { baseUrl: `http://127.0.0.1:${String(port)}`, gateway, workers };
}

function lease(gateway: TestEnv, agent: string, extra: readonly string[]): Promise<CliResult> {
  return gateway.cli(["lease", "--platform", "ios", "--agent-id", agent, ...extra], FAST);
}

async function granted(gateway: TestEnv, agent: string, extra: readonly string[]): Promise<Grant> {
  const result = await lease(gateway, agent, [...extra, "--detach"]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as Grant;
}

async function dispatchedEvents(gateway: TestEnv): Promise<unknown[]> {
  return (await gateway.events())
    .filter((entry) => entry.event === "request.dispatched")
    .map((entry) => entry.payload);
}

function expectFailure(result: CliResult, code: string, exit: number): void {
  expect(result.error, result.stderr).toMatchObject({ code });
  expect(result.code).toBe(exit);
}

function isQueuedAt(event: unknown, position: number): boolean {
  const record = event as Record<string, unknown>;
  return record["stage"] === "queued" && record["queuePosition"] === position;
}

async function queuedAt(handle: CliBackgroundHandle, position: number): Promise<void> {
  await waitFor(() => handle.progressEvents().some((event) => isQueuedAt(event, position)), {
    label: `a request queued at position ${String(position)}`,
    timeout: 30_000,
  });
}

describe("a gateway routes a physical request by the enrolled devices its workers report", () => {
  it('--physical --device "iPhone 15 Pro" --os ">=18 <19" is granted the device matching both; with --os ">=17 <18", and with --os 18, and only an iOS 18.4 device enrolled, it fails at once with UNKNOWN_MODEL, and the --os 18 message names the range form', async () => {
    const { gateway } = await startFleet([{ ios: [IPHONE], label: "worker-a" }]);

    const matching = await granted(gateway, "agent-1", [
      "--physical",
      "--device",
      "iPhone 15 Pro",
      "--os",
      ">=18 <19",
    ]);
    expect(matching.device.driverDeviceId).toBe(UDID);
    expect((await gateway.cli(["release", matching.lease.id], FAST)).code).toBe(0);

    const below = await lease(gateway, "agent-2", [
      "--physical",
      "--device",
      "iPhone 15 Pro",
      "--os",
      ">=17 <18",
    ]);
    expectFailure(below, "UNKNOWN_MODEL", EXIT_UNSERVABLE);
    const exact = await lease(gateway, "agent-3", [
      "--physical",
      "--device",
      "iPhone 15 Pro",
      "--os",
      "18",
    ]);
    expectFailure(exact, "UNKNOWN_MODEL", EXIT_UNSERVABLE);
    expect(exact.error?.message).toContain('--os ">=18 <19"');
    expect(await dispatchedEvents(gateway)).toHaveLength(1);
  });

  it("a second --physical request for the only enrolled match waits, and is granted after the first lease is released and the device reclaimed", async () => {
    const { gateway } = await startFleet([{ ios: [IPHONE], label: "worker-a" }]);
    const first = await granted(gateway, "agent-1", ["--physical"]);
    const waiter = gateway.cliBackground([
      "lease",
      "--platform",
      "ios",
      "--physical",
      "--agent-id",
      "agent-2",
    ]);
    await queuedAt(waiter, 1);

    expect((await gateway.cli(["release", first.lease.id], FAST)).code).toBe(0);

    const second = JSON.parse(await waiter.firstStdoutLine(30_000)) as Grant;
    expect(second.device).toMatchObject({ driverDeviceId: UDID, physical: true });
  });
});

describe("through a gateway, a physical lease is driven with the worker's tool, aimed at the leased device", () => {
  it("simlock adb --lease <id> on a physical Android lease runs on the worker, aimed at the leased serial, and exits with the tool's code", async () => {
    const { gateway } = await startFleet([{ android: [PIXEL], label: "worker-a" }]);
    const leased = await gateway.cli(
      ["lease", "--platform", "android", "--physical", "--detach"],
      FAST,
    );
    expect(leased.code, leased.stderr).toBe(0);
    const grant = leased.json as Grant;
    expect(grant.device.driverDeviceId).toBe(SERIAL);

    const exec = await gateway.cli(
      ["adb", "--lease", grant.lease.id, "devices", "--fake-exec-exit=3"],
      { input: "", timeout: 30_000 },
    );

    expect(exec.code, exec.stderr).toBe(3);
    expect((JSON.parse(exec.stdout) as { argv: string[] }).argv).toContain(SERIAL);
  });
});
