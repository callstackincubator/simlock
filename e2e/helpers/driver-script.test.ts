import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OutOfProcessFakeDriver } from "../fake-driver/fake-driver.js";
import type { ScriptedPhysicalDevice } from "../fake-driver/types.js";
import { driverScriptControl } from "./driver-script.js";

const pause = vi.hoisted(() => ({
  betweenTruncateAndWrite: undefined as (() => Promise<void>) | undefined,
}));

// why: `writeFile` opens its path with O_TRUNC and writes after; the window between the two is
// what a daemon polling the script meets now and then (#2366). This writeFile does the same two
// steps through the real module and runs the test's read in between, so the window is hit every run.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const [path, data, options] = args;
      const handle = await actual.open(path as string, "w");
      try {
        await pause.betweenTruncateAndWrite?.();
        await handle.writeFile(data, options);
      } finally {
        await handle.close();
      }
    },
  };
});

const LOCKED: ScriptedPhysicalDevice = {
  ids: ["PHONE-A"],
  refusal: { message: "scripted locked for PHONE-A", reason: "locked" },
};
const SECOND: ScriptedPhysicalDevice = { ids: ["PHONE-B"] };

const directories: string[] = [];

afterEach(async () => {
  pause.betweenTruncateAndWrite = undefined;
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

// why: the driver-script helper is a file of the e2e lane, outside any module surface, and the
// read that lands mid-rewrite is forced only here.
describe("driverScriptControl", () => {
  it("shows a daemon that inspects a phone while merge rewrites the script the phone's scripted refusal, not not-connected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "simlock-driver-script-"));
    directories.push(dir);
    const path = join(dir, "fake-driver-script.json");
    const control = driverScriptControl(path);
    const driver = new OutOfProcessFakeDriver({
      clock: { cancel: () => undefined, now: () => 0, setTimer: () => undefined },
      logPath: undefined,
      platform: "ios",
      scriptPath: path,
    });
    const locked = {
      enrollable: false,
      message: "scripted locked for PHONE-A",
      reason: "locked",
    };
    await control.set({ ios: { physicalDevices: [LOCKED] } });
    expect(await driver.inspectPhysical("PHONE-A"), "before the rewrite").toEqual(locked);

    const during: unknown[] = [];
    pause.betweenTruncateAndWrite = async () => {
      during.push(await driver.inspectPhysical("PHONE-A"));
    };
    await control.merge({ ios: { physicalDevices: [LOCKED, SECOND] } });
    pause.betweenTruncateAndWrite = undefined;

    expect(during, "read while the script is rewritten").toEqual([locked]);
    expect(await driver.inspectPhysical("PHONE-A"), "after the rewrite").toEqual(locked);
    expect(await control.get()).toEqual({ ios: { physicalDevices: [LOCKED, SECOND] } });
  });

  it("shows a daemon that inspects a phone while a reclaim records the removed apps the phone's scripted refusal, not not-connected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "simlock-driver-script-"));
    directories.push(dir);
    const path = join(dir, "fake-driver-script.json");
    const control = driverScriptControl(path);
    const driver = new OutOfProcessFakeDriver({
      clock: { cancel: () => undefined, now: () => 0, setTimer: () => undefined },
      logPath: undefined,
      platform: "ios",
      scriptPath: path,
    });
    const withApps: ScriptedPhysicalDevice = {
      ...LOCKED,
      installedApps: ["kept.app", "stray.app"],
    };
    const locked = {
      enrollable: false,
      message: "scripted locked for PHONE-A",
      reason: "locked",
    };
    await control.set({ ios: { physicalDevices: [withApps] } });

    const during: unknown[] = [];
    pause.betweenTruncateAndWrite = async () => {
      during.push(await driver.inspectPhysical("PHONE-A"));
    };
    await driver.reclaim(
      {
        address: "PHONE-A",
        deviceId: "PHONE-A",
        driverData: {},
        enrolledApps: ["kept.app"],
        physical: true,
      },
      { clean: "standard" },
    );
    pause.betweenTruncateAndWrite = undefined;

    expect(during, "read while the script is rewritten").toEqual([locked]);
    expect(await control.get()).toEqual({
      ios: { physicalDevices: [{ ...withApps, installedApps: ["kept.app"] }] },
    });
  });

  it("settles two writes that overlap on one script and leaves one of them whole", async () => {
    const dir = await mkdtemp(join(tmpdir(), "simlock-driver-script-"));
    directories.push(dir);
    const control = driverScriptControl(join(dir, "fake-driver-script.json"));
    const first = { ios: { physicalDevices: [LOCKED] } };
    const second = { ios: { physicalDevices: [SECOND] } };

    const settled = await Promise.allSettled([control.set(first), control.set(second)]);

    expect(settled.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect([first, second]).toContainEqual(await control.get());
  });
});
