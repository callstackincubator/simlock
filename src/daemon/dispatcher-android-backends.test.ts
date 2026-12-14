import { describe, expect, it } from "vitest";

import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: android backends", () => {
  const LEASE = { model: "Pixel 7", osVersion: "34", platform: "android" } as const;

  function android(backends: readonly string[]): FakeDriver {
    return new FakeDriver({
      availableOsVersions: ["34"],
      backends: backends.map((id) => ({ id })),
      clock: new FakeClock(0),
      platform: "android",
    });
  }

  it("routes a virtual lease to the backend its requires names, else the first running backend in the operator's order", async () => {
    const rows = [
      { backends: ["avd", "fake"], requires: undefined, expected: "avd" },
      { backends: ["fake", "avd"], requires: undefined, expected: "fake" },
      { backends: ["avd", "fake"], requires: ["fake"], expected: "fake" },
      { backends: ["fake", "avd"], requires: ["avd"], expected: "avd" },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({ extraDrivers: [android(row.backends)] });
      const grant = await dispatcher.dispatch(
        "lease.request",
        {
          ...LEASE,
          requesterId: "a",
          ...(row.requires === undefined ? {} : { requires: [...row.requires] }),
        },
        session(),
      );

      expect(grant.device.spec.backend, JSON.stringify(row)).toBe(row.expected);
    }
  });
});
