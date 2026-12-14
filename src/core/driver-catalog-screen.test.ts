import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { DriverCatalog } from "./driver-catalog.js";
import { FakeDriver } from "../driver-api/testing.js";
import { type ScreenCapture, ScreenNotSupportedError } from "../driver-api/io/screen/index.js";

const settings = { bitrateKbps: 1500, fps: 30, maxDimension: 720 };
const device = { address: "a", deviceId: "d", driverData: {}, physical: false } as const;

describe("DriverCatalog screens", () => {
  it("opens a screen through the driver of the device's platform, with the caller's settings and signal", async () => {
    const opened: string[] = [];
    let passed: { settings: unknown; signal: AbortSignal } | undefined;
    const capture: ScreenCapture = {
      open: async (target, given, signal) => {
        opened.push(target.deviceId);
        passed = { settings: given, signal };
        return { body: new ReadableStream(), close: async () => undefined };
      },
      unavailable: async () => undefined,
    };
    const catalog = new DriverCatalog([
      new FakeDriver({ clock: new FakeClock(), platform: "ios", screenCapture: capture }),
      new FakeDriver({ clock: new FakeClock(), platform: "android" }),
    ]);
    const signal = new AbortController().signal;
    await catalog.openScreen("ios", device, settings, signal);
    expect(opened).toEqual(["d"]);
    expect(passed?.settings).toEqual(settings);
    expect(passed?.signal).toBe(signal);
  });

  it("refuses a platform whose driver offers no screen as not supported", async () => {
    const catalog = new DriverCatalog([
      new FakeDriver({ clock: new FakeClock(), platform: "android" }),
    ]);
    await expect(
      catalog.openScreen("android", device, settings, new AbortController().signal),
    ).rejects.toBeInstanceOf(ScreenNotSupportedError);
  });

  it("reports availability only for drivers that offer a screen, with the reason one cannot", async () => {
    const catalog = new DriverCatalog([
      new FakeDriver({
        clock: new FakeClock(),
        platform: "ios",
        screenCapture: {
          open: async () => {
            throw new Error("unused");
          },
          unavailable: async () => "No capture program at /x",
        },
      }),
      new FakeDriver({ clock: new FakeClock(), platform: "android" }),
    ]);
    expect(await catalog.screenAvailability()).toEqual([
      { platform: "ios", reason: "No capture program at /x" },
    ]);
  });
});
