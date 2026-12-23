import { describe, expect, it } from "vitest";
import { BackendRejectedError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { testBackendModule } from "../../../platform/testing.js";
import { Lab, listed, PHONE, PHONE_UDID, wire } from "./test-physical.js";
import { iosBackendModules } from "../../modules.js";
import { PHYSICAL_DEVICE } from "../../test-index.js";

// why: B7 (ADR 0131): no virtual backend stands between an operator and an enrolled iPhone.
describe("the iOS platform driver of a worker that runs no simulators", () => {
  it.each([
    ["ios.virtualDevices is false", []],
    ["it lists only a backend whose engine is down", ["down"]],
  ] as const)(
    "lists an attached iPhone, inspects it for enrolment and reclaims it when %s",
    async (_name, virtualDevices) => {
      const down = testBackendModule({
        clock: new FakeClock(),
        engineDown: () => new BackendRejectedError("engine-unreachable", "no answer"),
        id: "down",
        platform: "ios",
      });
      const lab = new Lab()
        .list([listed(PHONE_UDID)])
        .list([wire(PHONE)])
        .lock(PHONE_UDID)
        .apps(PHONE_UDID, ["com.example.kept"])
        .apps(PHONE_UDID, ["com.example.kept", "com.example.left"])
        .uninstall(PHONE_UDID, "com.example.left");
      const driver = await lab.driver(lab.runner, undefined, {
        listed: virtualDevices,
        modules: [...iosBackendModules, down],
      });

      expect(driver.rejections.map(({ payload }) => [payload.platform, payload.backend])).toEqual(
        virtualDevices.map((id) => ["ios", id]),
      );
      expect(driver.backends!()).toEqual([]);
      expect(await driver.listAttachedPhysical()).toEqual([PHONE_UDID]);
      expect(await driver.inspectPhysical(PHONE_UDID)).toMatchObject({
        driverDeviceId: PHONE_UDID,
        enrollable: true,
      });
      expect(await driver.reclaim(PHYSICAL_DEVICE, { clean: "standard" })).toMatchObject({
        strategy: "uninstall",
      });
      expect(lab.calls().at(-1)).toEqual([
        "xcrun",
        "devicectl",
        "device",
        "uninstall",
        "app",
        "--device",
        PHONE_UDID,
        "com.example.left",
      ]);
    },
  );
});
