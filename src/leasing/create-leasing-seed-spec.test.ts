import { describe, expect, it } from "vitest";

import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { androidRequest, createHarness } from "./test-create-leasing.js";

describe("createLeasing seed spec on an Android driver of several backends", () => {
  const seedSpecOn = async (ids: readonly string[] | undefined) => {
    const driver = new FakeDriver({
      availableOsVersions: ["36"],
      ...(ids === undefined ? {} : { backends: ids.map((id) => ({ id })), defaultBackend: "avd" }),
      clock: new FakeClock(1_000),
      knownModels: [androidRequest.model],
      platform: "android",
    });
    const harness = await createHarness({ driver });
    return harness.engine.leasing.resolveSeedSpec({
      model: androidRequest.model,
      platform: "android",
    });
  };

  it("resolves a seed spec on the avd backend alone whatever the order, refuses one with no avd backend running, and names no backend on a driver that has none", async () => {
    expect((await seedSpecOn(["avd"])).backend, "avd alone").toBe("avd");
    expect((await seedSpecOn(["redroid", "avd"])).backend, "avd second").toBe("avd");
    await expect(seedSpecOn(["redroid"])).rejects.toThrow("no android driver settles seeds");
    expect((await seedSpecOn(undefined)).backend, "a driver with no backends").toBeUndefined();
  });
});
