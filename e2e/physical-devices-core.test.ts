import { describe, expect, it } from "vitest";

import { type TestEnv, waitFor, withDaemon } from "./helpers/index.js";
import {
  HELD_LEASE,
  LEASED,
  PHYSICAL_AGENT,
  PHYSICAL_MODEL,
  PHYSICAL_OS,
  READY,
  RECLAIMING,
  callsNaming,
  seedPhysicalState,
  type PhysicalSeed,
  type SeededLease,
  type ShutdownSimulatorSeed,
} from "./helpers/physical-state.js";

/**
 * why: the core knows a device record may be physical (ADR 0022): a physical record is written into
 * `state.db`'s `devices` table by hand, as the tests below do, and every path that acts on
 * simulators and emulators leaves it alone. "No driver call names it" means the fake driver's
 * call log has no call whose arguments carry the record's `driverDeviceId`.
 */

const IOS = {
  availableOsVersions: [PHYSICAL_OS],
  defaultModels: { phone: ["iPhone 16"] },
  knownModels: [PHYSICAL_MODEL, "iPhone 16"],
  modelClasses: { "iPhone 16": "phone", [PHYSICAL_MODEL]: "phone" },
} as const;

interface Row {
  readonly id: string;
  readonly driverDeviceId?: string;
  readonly state: string;
  readonly physical?: boolean;
  readonly class?: string;
  readonly mode?: string;
  readonly enrolledApps?: unknown;
  readonly lastLeaseEndedAt?: number;
  readonly spec: { readonly model: string; readonly physical?: boolean };
}

interface Capacity {
  readonly used: number;
  readonly running: number;
  readonly warm: number;
}

async function startWith(
  physical: readonly PhysicalSeed[],
  options: {
    readonly leases?: readonly SeededLease[];
    readonly simulators?: readonly ShutdownSimulatorSeed[];
    readonly config?: Record<string, unknown>;
    readonly script?: Record<string, unknown>;
  } = {},
): Promise<TestEnv> {
  const env = await withDaemon({
    agentId: PHYSICAL_AGENT,
    configOverrides: options.config ?? {},
    driverScript: { ios: { ...IOS, ...options.script } },
    mode: "auto",
  });
  await seedPhysicalState(env, physical, options.leases ?? [], options.simulators ?? []);
  const started = await env.startDaemon();
  expect(started.code, started.stderr).toBe(0);
  return env;
}

async function rows(env: TestEnv): Promise<Row[]> {
  const result = await env.cli(["list", "--devices"]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as Row[];
}

async function stateOf(env: TestEnv, id: string): Promise<string | undefined> {
  return (await rows(env)).find((row) => row.id === id)?.state;
}

async function expectState(env: TestEnv, id: string, state: string): Promise<void> {
  expect(await stateOf(env, id), `${id} is listed as ${state}`).toBe(state);
}

async function iosCapacity(env: TestEnv): Promise<Capacity> {
  const result = await env.cli(["status", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  return (result.json as { capacity: { ios: Capacity } }).capacity.ios;
}

async function named(env: TestEnv, ...names: string[]) {
  return (await env.events()).filter((entry) => names.includes(entry.event));
}

interface Grant {
  readonly lease: { readonly id: string };
  readonly device: Row & { readonly driverDeviceId: string };
}

let agents = 0;

async function leaseSimulator(env: TestEnv, extra: readonly string[]): Promise<Grant> {
  agents += 1;
  const result = await env.cli([
    "lease",
    "--platform",
    "ios",
    "--agent-id",
    `sim-agent-${String(agents)}`,
    "--detach",
    ...extra,
  ]);
  expect(result.code, result.stderr).toBe(0);
  return result.json as Grant;
}

describe("the core knows physical devices", () => {
  it("a daemon started, then restarted, with a ready, a leased and a reclaiming physical record keeps each in its state, the lease renews for its owner, and no driver call names any of them", async () => {
    const env = await startWith([READY, LEASED, RECLAIMING], { leases: [HELD_LEASE(600_000)] });

    for (const restarts of [0, 1]) {
      if (restarts === 1) await env.restartDaemon();
      await expectState(env, READY.id, "ready");
      await expectState(env, LEASED.id, "leased");
      await expectState(env, RECLAIMING.id, "reclaiming");
    }

    const renewed = await env.cli(["lease", "renew", "lse_pheld"]);
    expect(renewed.code, renewed.stderr).toBe(0);
    expect(
      await callsNaming(
        env,
        READY.driverDeviceId,
        LEASED.driverDeviceId,
        RECLAIMING.driverDeviceId,
      ),
    ).toEqual([]);
  });

  it("a leased physical record whose lease deadline passed before the daemon started: right after start the lease ends with lease.expired, the record is reclaimed back to ready with device.reclaimed strategy uninstall, and no lease.released with reason device-lost", async () => {
    const env = await startWith([LEASED], { leases: [HELD_LEASE(-60_000)] });
    const startedAfter = Date.now() - 60_000;

    await waitFor(async () => (await named(env, "lease.expired")).length > 0, {
      label: "the lease expires right after start",
    });
    expect((await named(env, "lease.expired")).map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ leaseId: "lse_pheld" }),
    ]);
    await waitFor(async () => (await stateOf(env, LEASED.id)) === "ready", {
      label: "the expired lease's reclaim returns the record to ready",
    });
    const row = (await rows(env)).find((candidate) => candidate.id === LEASED.id);
    expect(row?.lastLeaseEndedAt).toBeGreaterThan(startedAfter);
    expect((await named(env, "device.reclaimed")).map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ deviceId: LEASED.id, strategy: "uninstall" }),
    ]);
    expect(
      (await named(env, "lease.released")).filter(
        (entry) => (entry.payload as { reason?: string }).reason === "device-lost",
      ),
    ).toEqual([]);
  });

  it("with limits.ios.maxDevices 1 and maxRunning 1 and a ready physical record, lease --platform ios --no-wait is granted a new simulator, not NO_CAPACITY; the physical record stays ready, and status' iOS used, running and warm count only the simulator", async () => {
    const env = await startWith([READY], {
      config: { limits: { ios: { maxDevices: 1, maxRunning: 1 }, maxRunning: 1 } },
    });

    const granted = await leaseSimulator(env, ["--no-wait"]);

    expect(granted.device.id).not.toBe(READY.id);
    await expectState(env, READY.id, "ready");
    expect(await iosCapacity(env)).toMatchObject({ running: 1, used: 1, warm: 0 });
  });

  it("with a ready and a reclaiming physical record and two idle simulators, nuke --delete-devices --yes destroys both simulators, keeps both physical records in their states, and no shutdown or destroy call names them", async () => {
    const simulators = [
      { driverDeviceId: "fake-ios-idle-a", id: "dev_vidlea" },
      { driverDeviceId: "fake-ios-idle-b", id: "dev_vidleb" },
    ];
    const env = await startWith([READY, RECLAIMING], { simulators });

    const nuke = await env.cli(["nuke", "--delete-devices", "--yes"]);
    expect(nuke.code, nuke.stderr).toBe(0);

    const destroyed = (await env.driverLog.calls())
      .filter((call) => call.operation === "destroy")
      .map((call) => JSON.stringify(call.arguments));
    expect(destroyed).toHaveLength(2);
    for (const simulator of simulators) {
      expect(destroyed.filter((call) => call.includes(simulator.driverDeviceId))).toHaveLength(1);
    }
    await expectState(env, READY.id, "ready");
    await expectState(env, RECLAIMING.id, "reclaiming");
    expect(await callsNaming(env, READY.driverDeviceId, RECLAIMING.driverDeviceId)).toEqual([]);
  });

  it("status --json and list --devices show a physical record with physical true, class phone and no mode, and a simulator with physical false, its mode and no class", async () => {
    const env = await startWith([READY]);
    const sim = await leaseSimulator(env, ["--device", "iPhone 16", "--os", PHYSICAL_OS]);

    const status = (await env.cli(["status", "--json"])).json as { devices: Row[] };
    const listed = await rows(env);

    for (const devices of [status.devices, listed]) {
      const physical = devices.find((row) => row.id === READY.id);
      expect(physical?.physical).toBe(true);
      expect(physical?.class).toBe("phone");
      expect(physical?.mode).toBeUndefined();
      const simulator = devices.find((row) => row.id === sim.device.id);
      expect(simulator?.physical).toBe(false);
      expect(simulator?.mode).toBe("full");
      expect(simulator?.class).toBeUndefined();
    }
  });
});
