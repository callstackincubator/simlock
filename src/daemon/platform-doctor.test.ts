import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { Doctor } from "../core/index.js";
import { SerializedDecision } from "../core/domain/index.js";
import { loadTestRegistry, testConfig } from "../core/testing.js";
import { createPlatformDriver } from "../drivers/platform/index.js";
import { testBackendModule } from "../drivers/platform/testing.js";
import { FakeClock } from "../ports/clock/index.js";

// why: B12 (ADR 0131): doctor takes a platform's empty listing for devices gone, so a listing that failed must reach it as the failure, not as an empty list.
describe("doctor over the Android platform driver", () => {
  const platformOver = async (failures: Readonly<Record<string, string>>, clock: FakeClock) => {
    const modules = Object.entries(failures).map(([id, message], index) =>
      testBackendModule({
        clock,
        ...(index === 0 ? { default: true as const } : {}),
        fake: { availableOsVersions: ["34"], knownModels: ["Pixel 7"] },
        id,
        listFails: () => new Error(message),
        platform: "android",
      }),
    );
    const { driver } = await createPlatformDriver({
      clock,
      listed: Object.keys(failures),
      modules,
      platform: "android",
      recorded: [],
      services: undefined,
      shared: {
        defaultModels: {},
        deviceRoot: "/devices/android",
        revalidateRoot: async () => undefined,
        virtualLeaseEnvironment: () => ({}),
      },
    });
    return driver;
  };

  it("fails with the first failure's message when every loaded backend cannot list its devices", async () => {
    const clock = new FakeClock(10_000);
    const eventBus = new EventBus(clock);
    const doctor = new Doctor({
      clock,
      config: testConfig(),
      decisions: new SerializedDecision(),
      drivers: [
        await platformOver({ avd: "avd cannot list", redroid: "redroid cannot list" }, clock),
      ],
      eventBus,
      registry: await loadTestRegistry({
        clock,
        eventBus,
        idGenerator: { generate: () => "id" },
      }),
    });

    await expect(doctor.reconcile({ fix: false })).rejects.toThrow("avd cannot list");
  });
});
