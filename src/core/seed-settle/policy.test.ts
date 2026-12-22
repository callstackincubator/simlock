import { describe, expect, it } from "vitest";

import { nextSettle, type SettleView } from "./policy.js";

const minute = 60_000;

const view = (over: Partial<SettleView> = {}): SettleView => ({
  bootedAt: [],
  candidates: [{ early: true, leases: 1, platform: "android", sourceId: "seed" }],
  diskFreeBytes: 10,
  freeBytesThreshold: 10,
  leaseWaiting: false,
  drained: false,
  now: 10 * minute,
  operator: [],
  pressure: "none",
  running: false,
  underWay: 0,
  ...over,
});

// why: pure logic of ADR 0119 and ADR 0107 with many cases; the settler's own tests prove it wired, through the rig.
describe("nextSettle", () => {
  it("holds a background settle while a lease request waits, after busy, and not an operator's", () => {
    expect(nextSettle(view()), "the same view with no request waiting").toMatchObject({
      kind: "settle",
      sourceId: "seed",
    });
    expect(nextSettle(view({ leaseWaiting: true }))).toEqual({
      kind: "wait",
      reason: "lease-waiting",
    });
    expect(nextSettle(view({ leaseWaiting: true, underWay: 1 })), "busy comes first").toEqual({
      kind: "wait",
      reason: "busy",
    });
    expect(
      nextSettle(
        view({
          leaseWaiting: true,
          operator: [{ platform: "android", specKey: "android|Pixel 9|36|" }],
        }),
      ),
      "an operator's call is not held",
    ).toMatchObject({ kind: "settle", operator: true });
  });

  it("marks a background settle chosen while the worker is not quiet as early, and a quiet one or an operator's as not", () => {
    const busy = { bootedAt: [9 * minute] };
    expect(nextSettle(view(busy))).toMatchObject({ early: true, kind: "settle" });
    expect(nextSettle(view())).toMatchObject({ early: false, kind: "settle" });
    expect(
      nextSettle(
        view({ ...busy, operator: [{ platform: "android", specKey: "android|Pixel 9|36|" }] }),
      ),
    ).toMatchObject({ early: false, operator: true });
  });

  it("while the worker is not quiet picks only among candidates whose driver settles early, and waits for the quiet rule when there is none", () => {
    const busy = { bootedAt: [9 * minute] };
    const ios = { early: false, leases: 5, platform: "ios", sourceId: "ios-seed" } as const;
    const android = { early: true, leases: 1, platform: "android", sourceId: "seed" } as const;
    expect(nextSettle(view({ ...busy, candidates: [ios, android] }))).toMatchObject({
      platform: "android",
    });
    expect(nextSettle(view({ ...busy, candidates: [ios] })), "no early candidate").toEqual({
      kind: "wait",
      reason: "quiet",
    });
    expect(
      nextSettle(view({ candidates: [ios, android] })),
      "when quiet, the most leased goes first",
    ).toMatchObject({ platform: "ios" });
  });
});
