import { describe, expect, it } from "vitest";

import { bootDevice, minute, quick, seedEvents, settlerRig } from "./test-rig.js";

const pixel = { model: "Pixel 9", osVersion: "36" };

describe("seed settler: an early settle", () => {
  it("starts a background settle of an Android quick seed with a lease at a check that is not quiet, once nothing holds it back", async () => {
    const rig = await settlerRig();
    const seen = seedEvents(rig);
    rig.android.sources = [quick("pixel-seed", 1, pixel)];
    await rig.started();
    await rig.advance(4 * minute);
    await bootDevice(rig);
    await rig.advance(minute);
    expect(
      rig.android.settles.map((call) => call.sourceId),
      "a device booted a minute ago",
    ).toEqual(["pixel-seed"]);
    expect(seen[0]).toMatchObject({
      event: "seed.settle-started",
      payload: { leases: 1, platform: "android", sourceId: "pixel-seed", trigger: "background" },
    });
  });
});
