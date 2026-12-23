import { describe, expect, it } from "vitest";

import { DriverCrashError } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import type { ComponentInstallRequest } from "./component-installer.js";
import {
  createHarness,
  flush,
  gibibyte,
  installs,
  ios,
  track,
} from "./test-component-installer.js";

const IOS_FOLDER = "/system/runtimes";
const ANDROID_FOLDER = "/home/sdk";

function android(component: string, extra: Partial<ComponentInstallRequest> = {}) {
  return { component, platform: "android" as const, ...extra };
}

async function twoPlatforms(options: {
  readonly iosBytes: number;
  readonly androidBytes: number;
  readonly freeBytes: number;
  readonly keepFreeBytes?: number;
  readonly estimated?: boolean;
  readonly iosKeptBytes?: number;
  readonly decisions?: { readonly run: () => Promise<never> };
}) {
  const { decisions, estimated = false, iosKeptBytes } = options;
  const harness = await createHarness({
    ...(decisions === undefined ? {} : { decisions }),
    drivers: (clock) => [
      new FakeDriver({
        availableOsVersions: [],
        clock,
        componentFootprint: { bytes: options.iosBytes * gibibyte, estimated, path: IOS_FOLDER },
        ...(iosKeptBytes === undefined ? {} : { keptBytes: iosKeptBytes * gibibyte }),
        platform: "ios",
      }),
      new FakeDriver({
        availableOsVersions: [],
        clock,
        componentFootprint: {
          bytes: options.androidBytes * gibibyte,
          estimated,
          path: ANDROID_FOLDER,
        },
        platform: "android",
      }),
    ],
    keepFreeBytes: (options.keepFreeBytes ?? 0) * gibibyte,
  });
  const [iosDriver, androidDriver] = harness.drivers as [FakeDriver, FakeDriver];
  iosDriver.holdInstalls();
  androidDriver.holdInstalls();
  const free = (gibibytes: number): void => {
    for (const root of [IOS_FOLDER, ANDROID_FOLDER]) {
      harness.filesystem.setDisk(root, "one disk", gibibytes * gibibyte);
    }
  };
  free(options.freeBytes);
  return { ...harness, androidDriver, free, iosDriver };
}

const REFUSED = { name: "InsufficientDiskSpaceError" };

describe("the disk space an install needs", () => {
  it("refuses an install that would leave less than the space to keep free, naming its need, the free space and the setting, and starts it with one byte more", async () => {
    const harness = await twoPlatforms({
      androidBytes: 8.2,
      freeBytes: 18.1,
      iosBytes: 1,
      keepFreeBytes: 10,
    });

    await expect(harness.installer.install(android("33"))).rejects.toMatchObject({
      ...REFUSED,
      message:
        "Not enough free disk space to install android 33: it needs 8.2 GiB, and 10.0 GiB must stay free (diskPressure.freeBytesThreshold), but only 18.1 GiB is free",
    });
    expect(installs(harness.androidDriver)).toEqual([]);
    expect(harness.events).toEqual([]);

    harness.free(18.2);
    void harness.installer.install(android("33")).catch(() => undefined);
    await flush();
    expect(installs(harness.androidDriver)).toEqual(["33"]);
  });

  it("says in a refusal that the size is an estimate", async () => {
    const harness = await twoPlatforms({
      androidBytes: 11,
      estimated: true,
      freeBytes: 5,
      iosBytes: 10,
    });

    await expect(harness.installer.install(android("33"))).rejects.toThrow(
      "it needs about 11.0 GiB (an estimate: its real size could not be read)",
    );
  });

  it("counts an iOS and an Android install in two folders of one disk together, and names the one that runs", async () => {
    const harness = await twoPlatforms({
      androidBytes: 9.8,
      freeBytes: 25,
      iosBytes: 7.8,
      keepFreeBytes: 10,
    });

    void harness.installer.install(ios("latest")).catch(() => undefined);
    await flush();

    await expect(harness.installer.install(android("33"))).rejects.toMatchObject({
      ...REFUSED,
      message: expect.stringMatching(
        /only 17\.\d GiB is free beside what is being installed: ios latest \(7\.8 GiB\)$/,
      ) as unknown,
    });
    expect(installs(harness.iosDriver)).toEqual(["latest"]);
    expect(installs(harness.androidDriver)).toEqual([]);
  });

  it("does not count two installs on two disks together", async () => {
    const harness = await twoPlatforms({ androidBytes: 6, freeBytes: 10, iosBytes: 6 });
    harness.filesystem.setDisk(ANDROID_FOLDER, "another disk", 10 * gibibyte);

    void harness.installer.install(ios("latest")).catch(() => undefined);
    void harness.installer.install(android("33")).catch(() => undefined);
    await flush();

    expect(installs(harness.iosDriver)).toEqual(["latest"]);
    expect(installs(harness.androidDriver)).toEqual(["33"]);
  });

  it("counts what a running install has written once: with half of it on the disk, a second install that fits starts and one that does not is refused at once", async () => {
    for (const [androidBytes, starts] of [
      [10, true],
      [10.1, false],
    ] as const) {
      const harness = await twoPlatforms({ androidBytes, freeBytes: 20, iosBytes: 10 });
      void harness.installer.install(ios("latest")).catch(() => undefined);
      await flush();
      harness.free(15);

      const second = track(harness.installer.install(android("33")));
      await flush();

      expect(installs(harness.androidDriver)).toEqual(starts ? ["33"] : []);
      if (starts) expect(second.settled()).toBe(false);
      else expect(second.error()).toMatchObject(REFUSED);
    }
  });

  it("counts the lower free space when something else has filled the disk since the first install started", async () => {
    const harness = await twoPlatforms({ androidBytes: 10, freeBytes: 20, iosBytes: 10 });
    void harness.installer.install(ios("latest")).catch(() => undefined);
    await flush();
    harness.free(9);

    await expect(harness.installer.install(android("33"))).rejects.toMatchObject(REFUSED);
  });

  it("counts what a finished install kept while another still runs: all it needed when that was not measured or its record failed, and nothing of a failed one", async () => {
    const unrecorded = { run: () => Promise.reject(new Error("the disk is gone")) };
    for (const [ends, options, freeAfter, starts] of [
      ["not measured", {}, 19, false],
      ["measured", { iosKeptBytes: 7 }, 23, true],
      ["measured, and only its blocks do not fit", { iosKeptBytes: 9 }, 21, false],
      ["not recorded", { decisions: unrecorded }, 19, false],
      ["failed", {}, 30, true],
    ] as const) {
      const harness = await twoPlatforms({
        androidBytes: 10,
        freeBytes: 30,
        iosBytes: 11,
        ...options,
      });
      // why: this install has written nothing yet when the third starts, so all it needs is still to come.
      void harness.installer.install(android("33")).catch(() => undefined);
      await flush();
      if (ends === "failed") {
        harness.iosDriver.failOn("installComponent", 1, new DriverCrashError("broken"));
      }
      const first = track(harness.installer.install(ios("26.0")));
      await flush();
      harness.iosDriver.releaseInstalls();
      await flush();
      expect(first.settled(), ends).toBe(true);
      harness.free(freeAfter);

      const third = track(harness.installer.install(ios("27.0")));
      await flush();

      expect(installs(harness.iosDriver), ends).toEqual(starts ? ["26.0", "27.0"] : ["26.0"]);
      if (!starts) expect(third.error()).toMatchObject(REFUSED);
    }
  });

  it("reads the size once the install is at the front of its queue, inside its time limit", async () => {
    const harness = await createHarness();
    const sizesRead = () =>
      harness.ios.calls
        .filter((call) => call.operation === "componentFootprint")
        .map((call) => call.arguments[0]);
    harness.ios.holdInstalls();
    void harness.installer.install(ios("27.0")).catch(() => undefined);
    void harness.installer.install(ios("28.0")).catch(() => undefined);
    await flush();
    expect(sizesRead()).toEqual(["27.0"]);

    harness.ios.releaseInstalls();
    await flush();
    expect(sizesRead()).toEqual(["27.0", "28.0"]);
  });

  it("starts nothing when the installer closes while the driver reads what a component means, and ends the read", async () => {
    let ended = false;
    class ReadingDriver extends FakeDriver {
      override findComponent(
        _component: string,
        options?: { readonly signal: AbortSignal },
      ): ReturnType<FakeDriver["findComponent"]> {
        return new Promise((resolve) => {
          options?.signal.addEventListener("abort", () => {
            ended = true;
            resolve(undefined);
          });
        });
      }
    }
    const harness = await createHarness({
      drivers: (clock) => [new ReadingDriver({ availableOsVersions: [], clock, platform: "ios" })],
    });
    void harness.installer.install(ios("27")).catch(() => undefined);
    await flush();

    void harness.installer.close();
    await flush();

    expect(ended).toBe(true);
    expect(installs(harness.ios)).toEqual([]);
  });

  it("starts nothing when the installer closes while a size is read, and ends the read", async () => {
    let signal: AbortSignal | undefined;
    class ReadingDriver extends FakeDriver {
      override componentFootprint(
        _component: string,
        options?: { readonly signal: AbortSignal },
      ): ReturnType<FakeDriver["componentFootprint"]> {
        signal = options?.signal;
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve({ bytes: 0, estimated: true, path: IOS_FOLDER }),
          );
        });
      }
    }
    const harness = await createHarness({
      drivers: (clock) => [new ReadingDriver({ availableOsVersions: [], clock, platform: "ios" })],
    });
    const call = track(harness.installer.install(ios("27.0")));
    await flush();

    await harness.installer.close();

    expect(call.error()).toMatchObject({ name: "ComponentInstallerClosedError" });
    expect(installs(harness.ios)).toEqual([]);
  });

  it("installs a component with no footprint on a full disk", async () => {
    const harness = await createHarness({
      drivers: (clock) => [
        new FakeDriver({
          availableOsVersions: [],
          clock,
          componentsWithoutFootprint: ["redroid-34"],
          platform: "android",
        }),
      ],
      freeDiskBytes: 0,
      keepFreeBytes: gibibyte,
    });

    await expect(harness.installer.install(android("redroid-34"))).resolves.toMatchObject({
      outcome: "installed",
    });
    await expect(harness.installer.install(android("34"))).rejects.toMatchObject(REFUSED);
  });
});
