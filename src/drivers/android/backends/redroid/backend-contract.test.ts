import { backendContract } from "../../../../driver-api/testing.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { androidDeviceDataTable } from "../../modules.js";
import { androidFilesystem, binaries, createDriver } from "../../testing.js";
import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY } from "./images.js";
import { redroidModule } from "./index.js";
import { FakeRedroidEngine } from "./test-engine.js";

// why: B8: the contract every backend of a platform shares, run on Redroid over a faked engine that keeps its containers and images, through the platform driver as the core sees it.
backendContract("android redroid backend", {
  make: async () => {
    const filesystem = new MemoryFilesystem();
    await androidFilesystem({}, filesystem);
    const engine = new FakeRedroidEngine(
      [`${REDROID_REPOSITORY}:${REDROID_IMAGE_TAGS["34"]}`],
      binaries.adb,
    );
    const driver = await createDriver(
      filesystem,
      engine,
      {},
      { listed: ["redroid"], modules: [redroidModule] },
    );
    return {
      backend: await redroidModule.open(driver.services).start(),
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
      module: { ...redroidModule, tables: [androidDeviceDataTable] },
      request: { backend: "redroid", model: "Pixel 8", platform: "android" },
    };
  },
  missingOsVersion: "35",
  parts: { virtual: true },
  passthrough: { allowed: ["devices"], refused: ["kill-server"], tool: "adb" },
  processes: false,
  sources: false,
});
