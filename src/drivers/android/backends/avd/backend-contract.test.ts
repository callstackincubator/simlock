import { backendContract } from "../../../../driver-api/testing.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { androidDeviceDataTable } from "../../modules.js";
import { androidFilesystem, createDriver, EmulatorHost } from "../../testing.js";
import { avdModule } from "./index.js";

const emulator = {
  avdHome: "/simlock/devices/android",
  avdName: "one",
  configHash: "abc",
  imageIdentity: "system-images;android-34;google_apis;arm64-v8a",
  port: 5554,
  serial: "emulator-5554",
};

// why: the contract every backend of a platform shares, run on the emulators over a faked SDK and host that keep their AVDs and processes, through the platform driver as the core sees it.
backendContract("android avd backend", {
  make: async () => {
    const filesystem = new MemoryFilesystem();
    await androidFilesystem({}, filesystem);
    const host = new EmulatorHost(filesystem);
    host.avdIdentity =
      "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\n";
    const driver = await createDriver(filesystem, host.runner());
    return {
      backend: await avdModule.open(driver.services).start(),
      dataExample: emulator,
      dataReplacement: { ...emulator, port: 5556, serial: "emulator-5556" },
      dispose: async () => driver.dispose?.(),
      driver,
      // why: an emulator's rows sit in the table the Android platform has always kept, beside the module's own table of seeds and baselines.
      module: { ...avdModule, tables: [...(avdModule.tables ?? []), androidDeviceDataTable] },
      request: { model: "Pixel 5", platform: "android" },
    };
  },
  missingOsVersion: "35",
  parts: { virtual: true },
  passthrough: { allowed: ["devices"], refused: ["kill-server"], tool: "adb" },
});
