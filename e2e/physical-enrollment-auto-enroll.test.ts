import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { FakeDriverRefusalReason, ScriptedPhysicalDevice } from "./fake-driver/types.js";
import { type TestEnv, waitFor, withDaemon } from "./helpers/index.js";
import { observeFor } from "./helpers/physical-state.js";
import { readEnrolledApps } from "./helpers/state-db.js";
import {
  Added,
  IPHONE,
  PIXEL,
  UDID,
  daemonOptions,
  inspectCalls,
  named,
  refused,
  rows,
} from "./test-physical-enrollment.js";

const AUTO_ENROLL = { devices: { autoEnroll: true }, health: { probeIntervalMs: 200 } };

const IPHONE_TWO: ScriptedPhysicalDevice = {
  apps: ["com.example.second"],
  class: "phone",
  ids: ["00008110-00FFEEDDCCBB"],
  model: "iPhone 15 Pro",
  osVersion: "18.4",
};

async function autoDaemon(
  options: {
    readonly ios?: Record<string, unknown>;
    readonly android?: Record<string, unknown>;
    readonly config?: Record<string, unknown>;
    readonly platforms?: readonly ("ios" | "android")[];
  } = {},
): Promise<TestEnv> {
  const base = daemonOptions(options);
  return withDaemon({
    ...base,
    configOverrides: { ...AUTO_ENROLL, ...options.config },
  });
}

async function plug(
  env: TestEnv,
  platform: "ios" | "android",
  devices: readonly ScriptedPhysicalDevice[],
): Promise<void> {
  await env.driverScript.merge({ [platform]: { physicalDevices: devices } });
}

async function autoEnrollLog(env: TestEnv): Promise<string[]> {
  const text = await readFile(env.logPath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => (JSON.parse(line) as { message: string }).message)
    .filter((message) => message.startsWith("auto-enroll:"));
}

describe("devices.autoEnroll", () => {
  it("enrols a phone plugged in, an iPhone, an Android phone and a phone attached before the daemon starts, each with one device.enrolled initiator auto and its installed apps as kept apps", async () => {
    const env = await autoDaemon({ ios: { physicalDevices: [IPHONE] } });

    await plug(env, "ios", [IPHONE, IPHONE_TWO]);
    await plug(env, "android", [PIXEL]);

    await waitFor(async () => (await named(env, "device.enrolled")).length === 3, {
      label: "the three phones are enrolled",
    });
    const enrolled = (await named(env, "device.enrolled")).map(
      (entry) => entry.payload as Added & { readonly initiator: string },
    );
    expect(
      enrolled.map((payload) => [payload.driverDeviceId, payload.initiator, payload.appCount]),
    ).toEqual(
      expect.arrayContaining([
        [UDID, "auto", 12],
        ["00008110-00FFEEDDCCBB", "auto", 1],
        ["R58M123ABC", "auto", 1],
      ]),
    );
    expect(enrolled.every((payload) => !payload.reenrolled)).toBe(true);
    expect(
      readEnrolledApps(env)
        .map((apps) => apps.length)
        .sort(),
    ).toEqual([1, 1, 12]);
    expect((await rows(env)).map((row) => row.state)).toEqual(["ready", "ready", "ready"]);
  });

  it("retries a phone that cannot be enrolled and logs one auto-enroll line each time its reason changes, word for word, then enrols it once unlocked", async () => {
    const env = await autoDaemon();
    const [a, b, c] = [IPHONE, { ...IPHONE, ids: ["PHONE-B"] }, IPHONE_TWO];
    const line = (device: ScriptedPhysicalDevice, reason: FakeDriverRefusalReason) =>
      `auto-enroll: ios ${device.ids[0]} not enrolled: scripted ${reason} for ${device.ids[0]}`;

    await plug(env, "ios", [
      refused(a, "locked"),
      refused(b, "untrusted"),
      refused(c, "untrusted"),
    ]);
    await waitFor(async () => (await autoEnrollLog(env)).length === 3, { label: "three lines" });
    await observeFor(700, async () => {
      expect(await autoEnrollLog(env), "three runs at one reason write one line").toHaveLength(3);
    });
    await plug(env, "ios", [refused(a, "locked"), refused(b, "untrusted"), refused(c, "locked")]);
    await waitFor(async () => (await autoEnrollLog(env)).length === 4, { label: "locked line" });
    await plug(env, "ios", [
      refused(a, "locked"),
      refused(b, "untrusted"),
      refused(c, "untrusted"),
    ]);
    await waitFor(async () => (await autoEnrollLog(env)).length === 5, {
      label: "untrusted again",
    });
    await observeFor(700, async () => {
      expect(await autoEnrollLog(env)).toHaveLength(5);
    });
    await plug(env, "ios", [a, refused(b, "untrusted"), refused(c, "untrusted")]);
    await waitFor(async () => (await named(env, "device.enrolled")).length === 1, {
      label: "the unlocked phone is enrolled",
    });

    const lines = await autoEnrollLog(env);
    expect(lines).toEqual(
      expect.arrayContaining([line(a, "locked"), line(b, "untrusted"), line(c, "untrusted")]),
    );
    expect(lines.filter((entry) => entry.includes(String(c.ids[0])))).toEqual([
      line(c, "untrusted"),
      line(c, "locked"),
      line(c, "untrusted"),
    ]);
    expect(lines.filter((entry) => entry.includes(UDID))).toEqual([line(a, "locked")]);
    expect((await named(env, "device.enrolled")).map((entry) => entry.payload)).toEqual([
      expect.objectContaining({ driverDeviceId: UDID, initiator: "auto" }),
    ]);
  });

  it("grants a waiting physical request the auto-enrolled phone within one run, with no second request, and still fails a model with no record at once", async () => {
    const second: ScriptedPhysicalDevice = { ...PIXEL, ids: ["R58M456DEF"] };
    const env = await autoDaemon({ android: { physicalDevices: [PIXEL] } });
    await waitFor(async () => (await named(env, "device.enrolled")).length === 1, {
      label: "the first Pixel is enrolled",
    });
    const ask = (agent: string, model: string) => [
      "lease",
      "--platform",
      "android",
      "--physical",
      "--device",
      model,
      "--agent-id",
      agent,
    ];
    const first = await env.cli([...ask("agent-a", "Pixel 9"), "--detach"], { timeout: 30_000 });
    expect(first.code, first.stderr).toBe(0);
    const waiter = env.cliBackground(ask("agent-b", "Pixel 9"));
    await waitFor(async () => (await named(env, "lease.queued")).length === 1, {
      label: "the second request is queued",
    });

    await plug(env, "android", [PIXEL, second]);

    const grant = JSON.parse(await waiter.firstStdoutLine(30_000)) as {
      device: { driverDeviceId: string };
    };
    expect(grant.device.driverDeviceId).toBe("R58M456DEF");
    const unknown = await env.cli(ask("agent-c", "Galaxy S99"), { timeout: 30_000 });
    expect(unknown.error?.code).toBe("UNKNOWN_MODEL");
  });

  it("does nothing without the setting, unset or false: no device.enrolled and no inspectPhysical call after three runs", async () => {
    for (const devices of [undefined, { autoEnroll: false }]) {
      const env = await withDaemon({
        ...daemonOptions({ ios: { physicalDevices: [IPHONE] } }),
        configOverrides: {
          health: { probeIntervalMs: 200 },
          ...(devices === undefined ? {} : { devices }),
        },
      });
      await observeFor(700, async () => {
        expect(await named(env, "device.enrolled")).toEqual([]);
      });
      expect(await inspectCalls(env)).toEqual([]);
    }
  });
});
