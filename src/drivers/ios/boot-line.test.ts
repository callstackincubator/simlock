import { describe, expect, it } from "vitest";

import type { DriverDevice } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { IosSimctlDriver } from "./index.js";
import { memorySourceDatabase } from "./testing.js";
import {
  deviceRoot,
  driverData,
  instanceId,
  overridesRoot,
  plantManagedDevice,
} from "./test-slim.js";

// why: B1 to B5 of #2317 drive the whole driver, so a boot's turn is proved by the `simctl` calls it makes; this file holds the line's tests.
describe("the iOS boot line", () => {
  const prepareFull = { mode: "full", purpose: "prepare" } as const;

  function deviceNamed(index: number, runtimeId: string = driverData.runtimeId): DriverDevice {
    const udid = `00000000-0000-0000-0000-00000000000${String(index)}`;
    const data = { ...driverData, name: `simlock-device-${String(index)}`, runtimeId, udid };
    return { address: udid, deviceId: udid, driverData: data };
  }

  /** why: answers every call and records its verbs, so the order `simctl` saw is the test's evidence and an unscripted call is never an error. */
  function recordingRunner(): ProcessRunner & { readonly verbs: string[] } {
    const verbs: string[] = [];
    return {
      verbs,
      run: () => Promise.reject(new Error("the driver runs commands through spawn")),
      spawn(command, args, options) {
        const [verb, udid] = args.slice(3);
        verbs.push(`${String(verb)} ${String(udid).slice(-1)}`);
        return new ScriptedProcessRunner([{ match: { command, args: [...args] } }]).spawn(
          command,
          args,
          options,
        );
      },
      spawnStreaming: () => {
        throw new Error("the driver streams nothing here");
      },
    };
  }

  async function lineDriver(runner: ProcessRunner, clock: FakeClock) {
    const filesystem = new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    return await IosSimctlDriver.create({
      database: await memorySourceDatabase(),
      driverConfig: { deviceRoot },
      instanceId,
      simlockHome: "/home/.simlock",
      clock,
      filesystem,
      idGenerator: { generate: () => "device-1" },
      launchdOverridesRoot: overridesRoot,
      processRunner: runner,
      config: { slim: { bootTimeoutMs: 600_000, categories: ["widgets"] } },
    });
  }

  const full = { options: prepareFull, runtimeId: driverData.runtimeId } as const;
  const slim = {
    options: { mode: "slim", purpose: "prepare" },
    runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
  } as const;
  const recover = {
    options: { mode: "full", purpose: "recover" },
    runtimeId: driverData.runtimeId,
  } as const;
  const bootOf = (index: number) => [
    `boot ${String(index)}`,
    `bootstatus ${String(index)}`,
    `listapps ${String(index)}`,
  ];

  it.each([
    { title: "two full prepares", calls: [full, full], expected: [...bootOf(1), ...bootOf(2)] },
    {
      title: "two slim prepares",
      calls: [slim, slim],
      expected: [...bootOf(1), "spawn 1", ...bootOf(2), "spawn 2"],
    },
    {
      title: "three at once",
      calls: [full, full, full],
      expected: [...bootOf(1), ...bootOf(2), ...bootOf(3)],
    },
    {
      title: "a recover and a prepare",
      calls: [recover, full],
      expected: [...bootOf(1), ...bootOf(2)],
    },
  ])(
    "makeReady on several iOS devices at once boots them one at a time, in the order the calls reached the line, and each call resolves with its device: $title",
    async ({ calls, expected }) => {
      const devices = calls.map((call, index) => deviceNamed(index + 1, call.runtimeId));
      const clock = new FakeClock();
      const runner = recordingRunner();
      const driver = await lineDriver(runner, clock);

      const ready = Promise.all(
        devices.map((device, index) => driver.makeReady(device, calls[index]!.options)),
      );
      await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });

      expect((await ready).map((device) => device.deviceId)).toEqual(
        devices.map((device) => device.deviceId),
      );
      expect(runner.verbs.filter((verb) => !verb.startsWith("rename"))).toEqual(expected);
    },
  );

  it("makeReady renames the next device while the one before it boots, since a rename is outside the line", async () => {
    const [a, b] = [deviceNamed(1), deviceNamed(2)] as const;
    const clock = new FakeClock();
    const runner = recordingRunner();
    const driver = await lineDriver(runner, clock);

    const ready = Promise.all([driver.makeReady(a, prepareFull), driver.makeReady(b, prepareFull)]);
    await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });

    expect(runner.verbs.indexOf("rename 2")).toBeLessThan(runner.verbs.indexOf("listapps 1"));
  });
});
