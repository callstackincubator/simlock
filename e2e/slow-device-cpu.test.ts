import { describe, expect, it } from "vitest";

import { type TestEnv, withDaemon } from "./helpers/index.js";
import { events } from "./helpers/events.js";
import { sweepStaleDeviceSets } from "./helpers/ios-device-set.js";
import { requireAndroidSdk } from "./helpers/test-android-sdk.js";
import { DEVICE_READY_MS, waitFor } from "./helpers/wait.js";

interface CpuFigures {
  readonly cores?: number;
  readonly firstMinuteSeconds?: number;
}

interface CatalogPlatform {
  readonly platform: string;
  readonly models: readonly string[];
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
}

/** why: the lane installs no runtime, so the iOS lease takes a model the catalog pairs with a runtime that is there. */
async function iosModelAndOs(env: TestEnv): Promise<{ model: string; os: string }> {
  const catalog = await env.cli(["catalog", "--json", "--platform", "ios"]);
  expect(catalog.code, `catalog failed: ${catalog.stderr}`).toBe(0);
  const ios = (catalog.json as { platforms: CatalogPlatform[] }).platforms.find(
    (platform) => platform.platform === "ios",
  );
  const model = ios?.models.find((name) => (ios.modelRuntimes[name]?.length ?? 0) > 0);
  expect(model, "simlock catalog paired no iOS model with an installed runtime").toBeDefined();
  const os = ios?.modelRuntimes[model as string]?.[0];
  return { model: model as string, os: os as string };
}

async function lease(env: TestEnv, args: readonly string[]): Promise<string> {
  const result = await env.cli(["lease", ...args, "--detach"], { timeout: DEVICE_READY_MS });
  expect(result.code, `lease failed: ${result.stderr}`).toBe(0);
  return (result.json as { device: { id: string } }).device.id;
}

async function cpuOf(env: TestEnv, deviceId: string): Promise<CpuFigures | undefined> {
  const status = await env.cli(["status", "--json"]);
  if (status.code !== 0) throw new Error(`simlock status failed: ${status.stderr}`);
  return (status.json as { devices: { id: string; cpu?: CpuFigures }[] }).devices.find(
    (device) => device.id === deviceId,
  )?.cpu;
}

// why: this needs a real simulator and a real emulator on one Mac, and prints their figures: no bound is put on how much CPU a device uses.
describe.skipIf(process.platform !== "darwin")(
  "device CPU on real devices",
  { tags: ["slow", "ios", "android"] },
  () => {
    it(
      "a slim iOS simulator and an Android emulator held for 90 s each show CPU now and first-minute figures above 0 in status --json, and the events list one device.cpu-measured for each",
      { timeout: 900_000 },
      async () => {
        requireAndroidSdk();
        await sweepStaleDeviceSets();
        const env = await withDaemon({
          configOverrides: { ios: { defaultMode: "slim" }, warmPool: { learn: false } },
          driver: "real",
          keepSeeds: true,
        });
        const { model, os } = await iosModelAndOs(env);
        const simulator = await lease(env, [
          "--platform",
          "ios",
          "--device",
          model,
          "--os",
          os,
          "--mode",
          "slim",
          "--agent-id",
          "cpu-ios",
        ]);
        const emulator = await lease(env, [
          "--platform",
          "android",
          "--device",
          "Pixel 9",
          "--agent-id",
          "cpu-android",
        ]);

        const figures = new Map<string, CpuFigures>();
        await waitFor(
          async () => {
            for (const id of [simulator, emulator]) {
              const cpu = await cpuOf(env, id);
              if ((cpu?.cores ?? 0) > 0 && (cpu?.firstMinuteSeconds ?? 0) > 0)
                figures.set(id, cpu!);
            }
            return figures.size === 2;
          },
          {
            interval: 5_000,
            label: () => `figures seen for ${[...figures.keys()].join(", ") || "no device"}`,
            timeout: 180_000,
          },
        );
        console.info(
          `device CPU: simulator ${JSON.stringify(figures.get(simulator))}, emulator ${JSON.stringify(figures.get(emulator))}`,
        );

        const measured = (await events(env.env)).filter(
          (entry) => entry.event === "device.cpu-measured",
        );
        for (const id of [simulator, emulator]) {
          expect(
            measured.filter((entry) => (entry.payload as { deviceId: string }).deviceId === id),
            `device.cpu-measured events of ${id}`,
          ).toHaveLength(1);
        }
      },
    );
  },
);
