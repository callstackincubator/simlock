import { backendContract } from "../../../../driver-api/testing.js";
import { iosDeviceDataTable } from "../../modules.js";
import { iosDriverOver } from "../../testing.js";
import { simctlModule } from "./index.js";
import { simctlHostOptions } from "../../test-simctl-host.js";

const simulator = {
  deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
  name: "simlock-ios-1",
  runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
  udid: "9F2C0000-0000-0000-0000-000000000001",
};

// why: the contract every backend of a platform shares, run on the simulators over a scripted Mac that keeps them, through the platform driver as the core sees it.
backendContract("ios simctl backend", {
  make: async () => {
    const driver = await iosDriverOver(await simctlHostOptions());
    return {
      backend: await simctlModule.open(driver.services).start(),
      dataExample: simulator,
      dataReplacement: { ...simulator, slimSignature: "sig-1" },
      dispose: async () => driver.dispose?.(),
      driver,
      // why: a simulator's rows sit in the table the iOS platform has always kept, beside the module's own table of seeds and baselines.
      module: { ...simctlModule, tables: [...(simctlModule.tables ?? []), iosDeviceDataTable] },
      request: { model: "iPhone 16", platform: "ios" },
    };
  },
  missingOsVersion: "18.6",
  parts: { virtual: true },
  passthrough: { allowed: ["list"], refused: ["erase", "all"], tool: "simctl" },
});
