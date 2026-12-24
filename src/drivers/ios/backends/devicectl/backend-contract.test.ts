import { backendContract } from "../../../../driver-api/testing.js";
import { devicectlModule } from "./index.js";
import { Lab, listed, PHONE_UDID } from "./test-physical.js";

// why: the contract every backend of a platform shares, run on the iPhones alone: no backend with simulators is listed, and the phones are served all the same.
backendContract("ios devicectl backend", {
  make: async () => {
    const phones = [listed(PHONE_UDID)];
    // why: each case that asks for the phones reads the list once.
    const lab = new Lab().list(phones).list(phones).list(phones);
    const driver = await lab.driver(lab.runner, undefined, {
      listed: [],
      modules: [devicectlModule],
    });
    return {
      attachedPhones: [PHONE_UDID],
      backend: await devicectlModule.open(driver.services).start(),
      dispose: async () => driver.dispose?.(),
      driver,
      module: devicectlModule,
      request: { model: "iPhone 15 Pro", platform: "ios" },
    };
  },
  parts: { physical: true },
  sources: false,
});
