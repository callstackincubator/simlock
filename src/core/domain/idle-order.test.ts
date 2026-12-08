import { describe, expect, it } from "vitest";

import { selectIdleRunningVictim } from "./idle-order.js";

const device = (
  id: string,
  platform: "ios" | "android",
  state: "ready" | "leased" | "reclaiming" | "shutdown",
  lastLeaseEndedAt: number,
) => ({
  physical: false as const,
  createdAt: 0,
  driverData: {},
  driverDeviceId: id,
  id,
  lastLeaseEndedAt,
  mode: "full" as const,
  spec: { physical: false as const, model: id, osVersion: "1", platform },
  state,
});

// why: pure logic with many cases: the order idle devices are chosen for eviction.
describe("idle order", () => {
  it("selects deterministic LRU warm inventory in the blocking scope", () => {
    const devices = [
      device("ios-b", "ios", "ready", 10),
      device("android-old", "android", "ready", 1),
      device("ios-a", "ios", "ready", 10),
      device("ios-leased", "ios", "leased", 0),
      device("ios-reclaiming", "ios", "reclaiming", 0),
    ];

    expect(selectIdleRunningVictim(devices, { kind: "platform", platform: "ios" })?.id).toBe(
      "ios-a",
    );
    expect(selectIdleRunningVictim(devices, { kind: "global" })?.id).toBe("android-old");
  });

  it("does not treat shutdown, leased, or reclaiming devices as warm", () => {
    const devices = [
      device("shutdown", "ios", "shutdown", 0),
      device("leased", "ios", "leased", 0),
      device("reclaiming", "ios", "reclaiming", 0),
    ];

    expect(selectIdleRunningVictim(devices, { kind: "global" })).toBeUndefined();
  });
});
