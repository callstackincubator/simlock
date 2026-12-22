import { describe, expect, it } from "vitest";

import {
  belowDownloadFloor,
  IOS_DOWNLOAD_FLOOR_VERSION,
  IosDownloadFloorError,
} from "../drivers/ios/testing.js";
import { RuntimeMissingError } from "../driver-api/index.js";
import { refuseDownload } from "../gateway/testing.js";
import { runtimeMissing } from "./dispatcher-seed.js";

// why: the gateway may not import a driver, and the daemon composes both, so its copy of the iOS 16.0 download floor and the driver's refusal text are held equal to the driver's here (architecture rule 10); `seed.make` is handed the driver's floor and is held to it below.
describe("the gateway's iOS download floor", () => {
  const verdict = {
    kind: "reject",
    code: "RUNTIME_MISSING",
    message: "no runtime",
    reason: "no-worker",
  } as const;

  it.each(["9.3", "15.5", "15.9", "15.9.9", "16.0", "16.4", "17.0", "26.1"])(
    "refuses iOS %s with the driver's floor message exactly when the driver's floor does",
    (version) => {
      const waiter = {
        id: "w1",
        options: { allowDownload: true, ownerId: "o", requesterId: "r" },
        request: { model: "iPhone 17", osVersion: version, platform: "ios" },
      } as unknown as Parameters<typeof refuseDownload>[0];

      const refusal = refuseDownload(
        waiter,
        verdict,
        { policy: "workers" },
        "wrk_a",
        (_platform, _requires, osVersion) => osVersion,
      );

      expect(refusal !== undefined).toBe(belowDownloadFloor(version));
      if (refusal !== undefined) {
        expect(refusal.message).toBe(
          `Runtime missing for ios ${version}: ${new IosDownloadFloorError(version).message}`,
        );
      }
    },
  );
});

describe("the seed handler's iOS download floor", () => {
  // why: a range `<X` is wholly below the floor exactly when the highest version under it is, so each row names that version for the driver to judge.
  it.each([
    { range: "<15.9", highest: "15.8.9" },
    { range: "<16.0", highest: "15.9.9" },
    { range: "<16.0.1", highest: "16.0" },
    { range: "<16.1", highest: "16.0.9" },
  ])(
    "sends a seed for ios $range to Xcode exactly when the driver's floor puts $highest below it",
    ({ range, highest }) => {
      const refusal = runtimeMissing(
        new RuntimeMissingError("ios", range, { component: "latest" }),
        { model: "iPhone 17", osVersion: range },
        false,
        IOS_DOWNLOAD_FLOOR_VERSION,
        "11.0",
      );

      expect(refusal.message.includes("install one from Xcode")).toBe(belowDownloadFloor(highest));
    },
  );
});
