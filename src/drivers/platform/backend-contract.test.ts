import { backendContract } from "../../driver-api/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import { createPlatformDriver } from "./platform-driver.js";
import { testBackendModule } from "./testing.js";

const MODEL = { android: "Pixel 9", ios: "iPhone 16" } as const;

// why: the contract suite runs over the platform driver with this one module, so each part the test backend declares is judged as the core sees it, on both platforms (testing rule 8).
for (const platform of ["android", "ios"] as const) {
  for (const parts of [{ virtual: true }, { physical: true, virtual: false }] as const) {
    const label = `${platform} test backend, ${parts.virtual ? "virtual" : "physical"} part`;
    backendContract(label, {
      make: async () => {
        const module = testBackendModule({
          clock: new FakeClock(),
          default: true,
          fake: {
            availableOsVersions: ["17.0", "18.0"],
            knownModels: [MODEL[platform]],
            leaseEnvironment: { SIMLOCK_TEST_BACKEND: "1" },
          },
          id: "probe",
          parts,
          platform,
        });
        const { driver } = await createPlatformDriver({
          clock: new FakeClock(),
          listed: parts.virtual ? ["probe"] : [],
          modules: [module],
          platform,
          recorded: [],
          services: undefined,
          shared: {
            defaultModels: {},
            deviceRoot: "/devices",
            revalidateRoot: async () => {},
            virtualLeaseEnvironment: () => ({ SIMLOCK_TEST_BACKEND: "1" }),
          },
        });
        return {
          backend: await module.open(undefined).start(),
          dataExample: { serial: "dev_1", testBackend: "probe" },
          dataReplacement: { serial: "dev_2", testBackend: "probe" },
          dispose: async () => driver.dispose?.(),
          driver,
          module,
          request: { model: MODEL[platform], platform },
        };
      },
      missingOsVersion: "99.0",
      parts,
    });
  }
}
