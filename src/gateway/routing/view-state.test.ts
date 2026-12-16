import { describe, expect, it } from "vitest";

import {
  deviceFixture,
  leaseFixture,
  physicalDeviceFixture,
  type PhysicalPresenceFixture,
  statusFixture,
} from "../test-support.js";
import type { WorkerView } from "../worker-registry.js";
import { viewLoadKey } from "./view-state.js";

function view(overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    capacity: statusFixture().capacity,
    catalog: [],
    connection: "connected",
    devices: [{ ...deviceFixture("dev_1", "leased"), transitionAgeMs: 10 }],
    drained: false,
    health: "running",
    id: "wrk_a",
    lastSeenAt: 1_000,
    leases: [leaseFixture("lse_1", "dev_1")],
    queueDepth: 0,
    ...overrides,
  };
}

describe("viewLoadKey", () => {
  it("gives two views that differ only in lastSeenAt or transitionAgeMs the same key", () => {
    const base = view();
    const later = view({
      devices: [{ ...deviceFixture("dev_1", "leased"), transitionAgeMs: 5_000 }],
      lastSeenAt: 9_000,
    });

    expect(viewLoadKey(later)).toBe(viewLoadKey(base));
  });

  it("gives two views that differ only in a device's cpu the same key", () => {
    const withCpu = (cpu: { cores?: number; firstMinuteSeconds?: number } | undefined) =>
      view({
        devices: [{ ...deviceFixture("dev_1", "leased"), ...(cpu === undefined ? {} : { cpu }) }],
      });

    expect(viewLoadKey(withCpu({ cores: 1.3, firstMinuteSeconds: 95 }))).toBe(
      viewLoadKey(withCpu({ cores: 2.1 })),
    );
    expect(viewLoadKey(withCpu({ cores: 1.3 }))).toBe(viewLoadKey(withCpu(undefined)));
  });

  it("gives views that differ in capacity, queue depth, health, a device's state, or lease ids different keys", () => {
    const base = viewLoadKey(view());
    const capacity = statusFixture().capacity;
    const changed = [
      view({ capacity: { ...capacity, ios: { ...capacity.ios, running: 1 } } }),
      view({ queueDepth: 1 }),
      view({ health: "failed" }),
      view({ devices: [deviceFixture("dev_1", "ready")] }),
      view({ leases: [leaseFixture("lse_2", "dev_1")] }),
    ];

    for (const other of changed) expect(viewLoadKey(other)).not.toBe(base);
  });

  it("gives two views that differ only in physicalQueueDepth different keys", () => {
    const withPhysical = (depth: number) =>
      view({ physicalQueueDepth: depth } as Partial<WorkerView>);
    const starting = {
      connection: "connected",
      drained: false,
      health: "starting",
      id: "wrk_a",
      lastSeenAt: 1_000,
      physicalQueueDepth: 2,
    } as WorkerView;

    expect(viewLoadKey(withPhysical(1))).not.toBe(viewLoadKey(withPhysical(0)));
    expect(viewLoadKey(starting)).toBe(
      '{"devices":[],"health":"starting","leases":[],"physicalQueueDepth":2}',
    );
  });

  it("gives a starting view, which has no devices, leases or capacity, a key of its own", () => {
    const starting: WorkerView = {
      connection: "connected",
      drained: false,
      health: "starting",
      id: "wrk_a",
      lastSeenAt: 1_000,
    };

    expect(viewLoadKey(starting)).toBe('{"devices":[],"health":"starting","leases":[]}');
    expect(viewLoadKey(starting)).not.toBe(viewLoadKey(view()));
  });

  it("does not depend on the order the capacity fields were written in", () => {
    const base = view();
    const capacity = Object.fromEntries(
      Object.entries(statusFixture().capacity).reverse(),
    ) as WorkerView["capacity"];

    expect(viewLoadKey(view({ capacity }))).toBe(viewLoadKey(base));
  });
  it("gives two views that differ only in one physical device's presence, from not present to present or from one reason to another, different keys", () => {
    const withPresence = (presence?: PhysicalPresenceFixture) =>
      view({
        devices: [
          physicalDeviceFixture("dev_p", "ready", presence === undefined ? {} : { presence }),
        ],
      });
    const keys = [
      viewLoadKey(withPresence({ present: false, reason: "not-present" })),
      viewLoadKey(withPresence({ present: true })),
      viewLoadKey(withPresence({ present: false, reason: "locked" })),
      viewLoadKey(withPresence({ present: false, reason: "untrusted" })),
      viewLoadKey(withPresence()),
    ];

    expect(new Set(keys).size).toBe(keys.length);
    expect(viewLoadKey(withPresence({ present: true }))).toBe(
      viewLoadKey(withPresence({ present: true })),
    );
  });
});
