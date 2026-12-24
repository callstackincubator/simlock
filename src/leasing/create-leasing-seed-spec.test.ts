import { describe, expect, it } from "vitest";

import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { VirtualDevicesOffError } from "./errors/index.js";
import { androidRequest, createHarness, request as iosRequest } from "./test-create-leasing.js";

describe("createLeasing seed spec on an Android driver of several backends", () => {
  const seedSpecOn = async (ids: readonly string[] | undefined, virtualDevices = true) => {
    const driver = new FakeDriver({
      availableOsVersions: ["36"],
      ...(ids === undefined ? {} : { backends: ids.map((id) => ({ id })), defaultBackend: "avd" }),
      clock: new FakeClock(1_000),
      knownModels: [androidRequest.model],
      platform: "android",
    });
    const harness = await createHarness({ driver, virtualDevices: { android: virtualDevices } });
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
    // why: F6: with virtual devices off the platform's default backend does not run either, and the refusal is the phones-only one, never "no android driver settles seeds".
    await expect(seedSpecOn(["avd"], false)).rejects.toBeInstanceOf(VirtualDevicesOffError);
  });

  // why: ADR 0131 §4: iOS's default backend is the simulator one, so its seed spec names it just as Android's names avd.
  it("resolves an iOS seed spec on the simulator backend, and refuses one where it is not running", async () => {
    const seedSpecOnIos = async (ids: readonly string[]) => {
      const driver = new FakeDriver({
        availableOsVersions: [iosRequest.osVersion],
        backends: ids.map((id) => ({ id })),
        clock: new FakeClock(1_000),
        defaultBackend: "simctl",
        knownModels: [iosRequest.model],
        platform: "ios",
      });
      const harness = await createHarness({ driver });
      return harness.engine.leasing.resolveSeedSpec({
        model: iosRequest.model,
        platform: "ios",
      });
    };

    expect((await seedSpecOnIos(["simctl"])).backend).toBe("simctl");
    await expect(seedSpecOnIos(["other"])).rejects.toThrow("no ios driver settles seeds");
  });
});
