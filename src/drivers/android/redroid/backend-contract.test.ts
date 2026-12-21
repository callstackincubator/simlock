import { backendContract } from "../../../driver-api/testing.js";
import { FakeClock } from "../../../ports/clock/index.js";
import { FakeTcpProbe } from "../../../ports/tcp/index.js";
import { createPlatformDriver } from "../../platform/index.js";
import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY } from "./images.js";
import { androidDeviceDataTable } from "../modules.js";
import {
  redroidModuleOver,
  redroidPlatformBackend,
  startRedroidBackend,
  type RedroidBackendOptions,
} from "./index.js";
import { FakeRedroidEngine } from "./test-engine.js";

// why: B8: the contract every backend of a platform shares, run on Redroid over a faked engine that keeps its containers and images, through the platform driver as the core sees it.
backendContract("android redroid backend", {
  make: async () => {
    const clock = new FakeClock();
    let next = 0;
    const engine = new FakeRedroidEngine([`${REDROID_REPOSITORY}:${REDROID_IMAGE_TAGS["34"]}`]);
    const options: RedroidBackendOptions = {
      adb: "/sdk/adb",
      adbServerPort: 5038,
      baseEnv: {},
      bootTimeoutMs: 60_000,
      clock,
      docker: {},
      idGenerator: { generate: () => `dev${String((next += 1))}` },
      instanceId: "0123456789abcdef",
      processRunner: engine,
      tcpProbe: new FakeTcpProbe(),
    };
    const module = redroidModuleOver(async () => startRedroidBackend(options));
    const backend = redroidPlatformBackend(await startRedroidBackend(options));
    const { driver } = await createPlatformDriver({
      clock,
      listed: ["redroid"],
      modules: [module],
      platform: "android",
      recorded: [],
      services: undefined,
      shared: {
        defaultModels: {},
        deviceRoot: "/devices/android",
        // why: a passthrough naming no device is the platform's, which runs the same rules as its backends.
        passthroughTools: ["adb"],
        passthrough: async (tool, device, args, context) =>
          backend.passthrough!(tool, device, args, context),
        revalidateRoot: async () => undefined,
        virtualLeaseEnvironment: () => ({ ANDROID_ADB_SERVER_PORT: "5038" }),
      },
    });
    return {
      backend,
      dataExample: {
        container: "simlock-01234567-dev1",
        image: `${REDROID_REPOSITORY}:${REDROID_IMAGE_TAGS["34"]}`,
        imageId: "sha256:aa",
        port: 5700,
        serial: "127.0.0.1:5700",
      },
      dataReplacement: {
        container: "simlock-01234567-dev1",
        image: `${REDROID_REPOSITORY}:${REDROID_IMAGE_TAGS["34"]}`,
        imageId: "sha256:bb",
        port: 5701,
        serial: "127.0.0.1:5701",
      },
      dispose: async () => driver.dispose?.(),
      driver,
      // why: Redroid's rows sit in the table the Android platform has always kept, not in one of the backend's own.
      module: { ...module, tables: [androidDeviceDataTable] },
      request: { backend: "redroid", model: "Pixel 8", platform: "android" },
    };
  },
  missingOsVersion: "35",
  parts: { virtual: true },
  passthrough: { allowed: ["devices"], refused: ["kill-server"], tool: "adb" },
  processes: false,
  sources: false,
});
