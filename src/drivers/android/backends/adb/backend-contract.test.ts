import { backendContract } from "../../../../driver-api/testing.js";
import { androidFilesystem, createDriver } from "../../testing.js";
import { FakeTcpProbe } from "../../../../ports/tcp/index.js";
import { adbModule } from "./index.js";
import { PHONE, PhoneAdb, VERSION_REPLY_41 } from "./test-physical-handler.js";

// why: the contract every backend of a platform shares, run on the phones alone: no backend with emulators or containers is listed, and the phones are served all the same.
backendContract("android adb backend", {
  make: async () => {
    const tcpProbe = new FakeTcpProbe([5038]);
    tcpProbe.replyWith(VERSION_REPLY_41);
    const driver = await createDriver(
      await androidFilesystem(),
      new PhoneAdb(),
      { tcpProbe },
      { listed: [], modules: [adbModule] },
    );
    return {
      attachedPhones: [PHONE],
      backend: await adbModule.open(driver.services).start(),
      dispose: async () => driver.dispose?.(),
      driver,
      module: adbModule,
      request: { model: "SM-G991B", platform: "android" },
    };
  },
  parts: { physical: true },
  passthrough: { allowed: ["devices"], refused: ["kill-server"], tool: "adb" },
  processes: false,
  sources: false,
});
