import { describe, expect, it, vi } from "vitest";

import type { ObservedDevice, VirtualDevice, VirtualState, Platform } from "../driver-api/index.js";
import type { LeaseRecord } from "./domain/index.js";
import { SerializedDecision } from "./domain/index.js";
import { StartupConverger } from "./startup-converger.js";
import { StartupRead } from "./startup-read.js";

function device(
  id: string,
  platform: Platform,
  state: VirtualState,
  lastLeaseEndedAt: number,
  backend?: string,
): VirtualDevice {
  return {
    physical: false,
    createdAt: lastLeaseEndedAt,
    driverData: {},
    driverDeviceId: `driver-${id}`,
    id,
    lastLeaseEndedAt,
    spec: {
      physical: false,
      model: "test",
      osVersion: "1",
      platform,
      ...(backend === undefined ? {} : { backend }),
    },
    mode: "full",
    state,
  };
}

function createHarness(
  devices: VirtualDevice[],
  leases: LeaseRecord[] = [],
  darkPlatforms: ReadonlySet<Platform> = new Set(),
  observed: readonly ObservedDevice[] = [],
  extra: {
    readonly drainedBackends?: readonly { readonly platform: Platform; readonly id: string }[];
    readonly idlePlatforms?: readonly Platform[];
    readonly unreadableBackends?: readonly string[];
  } = {},
) {
  const order: string[] = [];
  const claimed = new Set<string>();
  const recovery = {
    recoverInterruptedReclaim: vi.fn(async (target: VirtualDevice) => {
      order.push(`recover:${target.id}`);
      updateState(target.id, "shutdown");
    }),
  };
  const quarantined = new Set<string>();
  const restored: string[] = [];
  const quarantineRestore = {
    restore: vi.fn((include: (target: VirtualDevice) => boolean) => {
      order.push("quarantine-restore");
      for (const target of devices) {
        if (quarantined.has(target.id) && include(target)) restored.push(target.id);
      }
    }),
  };
  const spentDeviceDeletion = {
    deleteSpent: vi.fn(async (target: VirtualDevice) => {
      order.push(`delete-spent:${target.id}`);
      updateState(target.id, "deleted");
    }),
  };
  const unsandboxedDeletion = {
    deleteUnsandboxed: vi.fn(async (target: VirtualDevice) => {
      order.push(`delete-unsandboxed:${target.id}`);
      updateState(target.id, "deleted");
    }),
  };
  const idleDeletion = {
    backends: extra.drainedBackends ?? [],
    deleteIdle: vi.fn(async (target: VirtualDevice) => {
      order.push(`delete-idle:${target.id}`);
    }),
    platforms: extra.idlePlatforms ?? [],
  };
  const converger = new StartupConverger({
    claims: { isClaimed: (deviceId) => claimed.has(deviceId) },
    decisions: new SerializedDecision(),
    idleDeletion,
    interruptedReclaimRecovery: recovery,
    quarantineRestore,
    registry: {
      get snapshot() {
        return { leases, virtualDevices: devices };
      },
    },
    spentDeviceDeletion,
    unsandboxedDeletion,
  });

  function updateState(deviceId: string, state: VirtualState): void {
    const index = devices.findIndex((item) => item.id === deviceId);
    const current = devices[index];
    if (current !== undefined) devices[index] = { ...current, state };
  }

  const read = new StartupRead(
    new Map(
      (["ios", "android"] as const)
        .filter((platform) => !darkPlatforms.has(platform))
        .map(
          (platform) =>
            [
              platform,
              {
                devices: observed,
                processes: [],
                ...(extra.unreadableBackends === undefined
                  ? {}
                  : { unreadableBackends: extra.unreadableBackends }),
              },
            ] as const,
        ),
    ),
  );

  return {
    claimed,
    converger,
    read,
    devices,
    leases,
    order,
    quarantined,
    quarantineRestore,
    recovery,
    restored,
    spentDeviceDeletion,
    unsandboxedDeletion,
  };
}

describe("StartupConverger", () => {
  it("leaves every ready device ready at startup", async () => {
    const older = device("older", "ios", "ready", 1);
    const newer = device("newer", "android", "ready", 2);
    const harness = createHarness([newer, older], []);

    await harness.converger.converge(harness.read);

    expect(harness.devices.map(({ id, state }) => ({ id, state }))).toEqual([
      { id: "newer", state: "ready" },
      { id: "older", state: "ready" },
    ]);
    expect(harness.recovery.recoverInterruptedReclaim).not.toHaveBeenCalled();
    expect(harness.spentDeviceDeletion.deleteSpent).not.toHaveBeenCalled();
  });

  it("deletes an unleased ready device its startup listing marked unsandboxed, and no other: sandboxed, unmarked, leased, claimed and shutdown ones stay", async () => {
    const mark = (id: string, sandboxed?: boolean): ObservedDevice => ({
      address: `driver-${id}`,
      deviceId: `driver-${id}`,
      driverData: {},
      runState: "running",
      ...(sandboxed === undefined ? {} : { sandboxed }),
    });
    const bare = device("bare", "ios", "ready", 1);
    const leased = device("leased", "ios", "leased", 2);
    const claimedBare = device("claimed", "ios", "ready", 3);
    const harness = createHarness(
      [
        bare,
        device("sandboxed", "ios", "ready", 4),
        device("unmarked", "ios", "ready", 5),
        leased,
        claimedBare,
        device("stopped", "ios", "shutdown", 6),
      ],
      [{ deviceId: leased.id } as LeaseRecord],
      new Set(),
      [
        mark("bare", false),
        mark("sandboxed", true),
        mark("unmarked"),
        mark("leased", false),
        mark("claimed", false),
      ],
    );
    harness.claimed.add(claimedBare.id);

    await harness.converger.converge(harness.read);

    expect(
      harness.unsandboxedDeletion.deleteUnsandboxed.mock.calls.map(([target]) => target.id),
    ).toEqual(["bare"]);
    expect(harness.devices.find((target) => target.id === "bare")?.state).toBe("deleted");
  });

  it("leaves every leased device leased at startup", async () => {
    const first = device("first", "ios", "leased", 1);
    const second = device("second", "ios", "leased", 2);
    const leases = [
      {
        deviceId: first.id,
        grantedAt: 0,
        id: "lease-1",
        requesterId: "a",
        ownerId: "a",
        lastRenewedAt: 0,
        idChosenByRequester: false,
        ttlMs: 60_000,
        ttlDeadline: 10,
      },
      {
        deviceId: second.id,
        grantedAt: 0,
        id: "lease-2",
        requesterId: "b",
        ownerId: "b",
        lastRenewedAt: 0,
        idChosenByRequester: false,
        ttlMs: 60_000,
        ttlDeadline: 10,
      },
    ];
    const harness = createHarness([first, second], leases);

    await harness.converger.converge(harness.read);

    expect(harness.devices.map(({ id, state }) => ({ id, state }))).toEqual([
      { id: "first", state: "leased" },
      { id: "second", state: "leased" },
    ]);
    expect(harness.recovery.recoverInterruptedReclaim).not.toHaveBeenCalled();
    expect(harness.spentDeviceDeletion.deleteSpent).not.toHaveBeenCalled();
  });

  it("leaves a platform the startup read could not list (no driver, or a listing that failed or hung) untouched instead of failing convergence", async () => {
    const interrupted = device("ios-reclaiming", "ios", "reclaiming", 1);
    const excess = device("ios-ready", "ios", "ready", 2);
    const androidInterrupted = device("android-reclaiming", "android", "reclaiming", 3);
    const harness = createHarness(
      [interrupted, excess, androidInterrupted],
      [],
      new Set<Platform>(["ios"]),
    );

    await harness.converger.converge(harness.read);

    expect(harness.recovery.recoverInterruptedReclaim).toHaveBeenCalledOnce();
    expect(harness.recovery.recoverInterruptedReclaim).toHaveBeenCalledWith(
      expect.objectContaining({ id: androidInterrupted.id }),
    );
    expect(harness.devices.find((item) => item.id === interrupted.id)?.state).toBe("reclaiming");
    expect(harness.devices.find((item) => item.id === excess.id)?.state).toBe("ready");
  });

  it("re-arms the retry of a quarantined device on a platform the read listed and none on a platform it could not list", async () => {
    const listed = device("android-quarantined", "android", "quarantined", 1);
    const unlisted = device("ios-quarantined", "ios", "quarantined", 2);
    const harness = createHarness([listed, unlisted], [], new Set<Platform>(["ios"]));
    harness.quarantined.add(listed.id).add(unlisted.id);

    await harness.converger.converge(harness.read);

    expect(harness.restored).toEqual(["android-quarantined"]);
  });

  it.each([
    [
      "a backend the listing reports unreadable",
      ["redroid"],
      [
        "quarantine-restore",
        "recover:avd-reclaiming",
        "delete-spent:avd-reclaiming",
        "delete-spent:avd-shutdown",
        "delete-idle:avd-ready",
        "delete-unsandboxed:avd-ready",
      ],
      ["avd-quarantined"],
    ],
    [
      "no backend unreadable",
      [],
      [
        "quarantine-restore",
        "recover:redroid-reclaiming",
        "recover:avd-reclaiming",
        "delete-spent:redroid-reclaiming",
        "delete-spent:avd-reclaiming",
        "delete-spent:redroid-shutdown",
        "delete-spent:avd-shutdown",
        "delete-idle:redroid-ready",
        "delete-idle:avd-ready",
        "delete-unsandboxed:redroid-ready",
        "delete-unsandboxed:avd-ready",
      ],
      ["redroid-quarantined", "avd-quarantined"],
    ],
  ] as const)(
    "starts none of its four steps and no quarantine re-arm for a device of an unreadable backend: %s",
    async (_name, unreadableBackends, order, restored) => {
      const devices = (["reclaiming", "shutdown", "ready", "quarantined"] as const).flatMap(
        (state, index) =>
          (["redroid", "avd"] as const).map((backend) =>
            device(`${backend}-${state}`, "android", state, index + 1, backend),
          ),
      );
      const bare = devices
        .filter((item) => item.state === "ready")
        .map((item): ObservedDevice => ({
          address: item.driverDeviceId,
          deviceId: item.driverDeviceId,
          driverData: {},
          runState: "running",
          sandboxed: false,
        }));
      const harness = createHarness(devices, [], new Set(), bare, {
        idlePlatforms: ["android"],
        unreadableBackends,
      });
      for (const item of devices)
        if (item.state === "quarantined") harness.quarantined.add(item.id);

      await harness.converger.converge(harness.read);

      expect(harness.order).toEqual(order);
      expect(harness.restored).toEqual(restored);
    },
  );

  it("deletes the idle devices of a drained backend of either platform and keeps its leased and claimed ones, deletes a leased one once its lease ended, and leaves the devices of every other backend and platform", async () => {
    const devices = [
      device("drained-ready", "android", "ready", 1, "redroid"),
      device("drained-leased", "android", "ready", 3, "redroid"),
      device("drained-claimed", "android", "ready", 4, "redroid"),
      device("drained-quarantined", "android", "quarantined", 5, "redroid"),
      device("listed-ready", "android", "ready", 6, "avd"),
      device("ios-ready", "ios", "ready", 7),
      device("ios-drained", "ios", "ready", 8, "simctl"),
      // why: a backend is matched with its platform: the id of an Android backend on an iOS record is no drained one.
      device("ios-same-id", "ios", "ready", 9, "redroid"),
    ];
    const leases = [{ deviceId: "drained-leased" } as LeaseRecord];
    const harness = createHarness(devices, leases, new Set(), [], {
      drainedBackends: [
        { id: "redroid", platform: "android" },
        { id: "simctl", platform: "ios" },
      ],
    });
    harness.claimed.add("drained-claimed");

    await harness.converger.converge(harness.read);

    expect(harness.order.filter((step) => step.startsWith("delete-idle:"))).toEqual([
      "delete-idle:drained-ready",
      "delete-idle:ios-drained",
    ]);

    expect(harness.order).not.toContain("delete-spent:drained-leased");

    // why: B35: the leased device is served to its end, and the next convergence finds it spent and deletes it.
    harness.leases.splice(0);
    const ended = harness.devices.findIndex((item) => item.id === "drained-leased");
    harness.devices[ended] = { ...harness.devices[ended]!, state: "shutdown" };
    await harness.converger.converge(harness.read);

    expect(harness.order).toContain("delete-spent:drained-leased");
  });

  it("is idempotent after recovery", async () => {
    const recovering = device("recovering", "ios", "reclaiming", 1);
    const ready = device("ready", "ios", "ready", 2);
    const harness = createHarness([recovering, ready], []);

    await harness.converger.converge(harness.read);
    await harness.converger.converge(harness.read);

    expect(harness.recovery.recoverInterruptedReclaim).toHaveBeenCalledOnce();
    expect(harness.quarantineRestore.restore).toHaveBeenCalledTimes(2);
  });

  it("sweeps no lease: a leased device keeps its lease across startup (ADR 0004)", async () => {
    // Pre-ADR-0004 this device's lease would have been released as orphaned, on the theory that a
    // restart proves its holder is dead. It proves nothing of the sort: the lease is TTL-bound,
    // its holder may reconnect and renew it, and if nobody does it expires on its own deadline
    // through the timer leasing restores.
    const leasedDevice = device("leased-device", "ios", "leased", 1);
    const leases = [
      {
        deviceId: leasedDevice.id,
        grantedAt: 0,
        id: "lease-1",
        requesterId: "a",
        ownerId: "a",
        lastRenewedAt: 0,
        idChosenByRequester: false,
        ttlMs: 60_000,
        ttlDeadline: 1000,
      },
    ];
    const harness = createHarness([leasedDevice], leases);

    await harness.converger.converge(harness.read);

    expect(harness.leases).toHaveLength(1);
    expect(harness.devices.find((item) => item.id === leasedDevice.id)?.state).toBe("leased");
  });

  it("deletes every spent virtual device found reclaiming or shutdown, after recovering interrupted reclaims, and keeps a never-leased one", async () => {
    // why: `device()` stamps `lastLeaseEndedAt`, so each record here has ended a lease and is
    // spent whatever its identity; only the never-leased one is stripped of the stamp.
    const spentReclaiming = device("spent-reclaiming", "ios", "reclaiming", 1);
    const spentShutdown = device("spent-shutdown", "ios", "shutdown", 2);
    const reusableShutdown = device("reusable-shutdown", "ios", "shutdown", 3);
    const { lastLeaseEndedAt: _unused, ...neverLeased } = device(
      "never-leased",
      "ios",
      "shutdown",
      4,
    );
    const harness = createHarness(
      [
        { ...spentReclaiming, leaseIdentity: "fresh" },
        { ...spentShutdown, leaseIdentity: "fresh" },
        { ...reusableShutdown, leaseIdentity: "reusable" },
        neverLeased,
      ],
      [],
    );

    await harness.converger.converge(harness.read);

    expect(harness.order).toEqual([
      "quarantine-restore",
      "recover:spent-reclaiming",
      "delete-spent:spent-reclaiming",
      "delete-spent:spent-shutdown",
      "delete-spent:reusable-shutdown",
    ]);
    expect(harness.devices.find((item) => item.id === neverLeased.id)?.state).toBe("shutdown");
  });
});
