import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { ProcessRunner } from "../../../../ports/process/index.js";
import type { ProcessEntry } from "../../../../ports/supervision/index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { recorded } from "../../../test-recordings.js";
import { avdDirectory, createDriver, ok, RecordingRunner } from "../../testing.js";
import { seedWorld } from "../../test-seed-world.js";

const entry = (pid: number, command: string): ProcessEntry => ({
  command,
  cpuSeconds: 1,
  pid,
  ppid: 1,
});
const qemu = entry(
  9_001,
  "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd simlock -port 5586 -no-snapshot-save -grpc 8586",
);
/** why: what outlives the saved device's emulator: another lease's emulator, and on Windows the console wrapper of this one (#1759). */
const lasting = [
  entry(
    9_002,
    "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd simlock -port 5588 -no-snapshot-save -grpc 8588",
  ),
  entry(9_003, "conhost.exe --headless emulator.exe -avd simlock -port 5586 -no-snapshot-save"),
];

/** why: a ready device whose daemon restarted: the new driver holds no process handle for the emulator, which still runs. */
async function restartedWorld(
  wrap: (runner: ProcessRunner) => ProcessRunner = (runner) => runner,
  options: { readonly recorded?: readonly ProcessEntry[]; readonly withTable?: boolean } = {},
) {
  const world = await seedWorld();
  const provisioned = await world.driver.provision(world.spec);
  const home = join(avdDirectory, provisioned.deviceId);
  // why: a saved device is typed by its own AVD's config, which the fake `avdmanager` writes only as far as RAM.
  await world.filesystem.writeFileAtomic(
    join(home, "simlock.avd", "config.ini"),
    "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\nhw.ramSize=2048\n",
  );
  const ready = await world.driver.makeReady(provisioned);
  world.table.set(options.recorded ?? [qemu, ...lasting]);
  const runner = new RecordingRunner(wrap(world.host.runner()));
  const driver = await createDriver(world.filesystem, runner, {
    clock: world.clock,
    database: world.database,
    ids: ["saved"],
    ...(options.withTable === false ? {} : { processTable: world.table }),
  });
  const copyTree = vi.spyOn(world.filesystem, "copyTree");
  return {
    ...world,
    copies: () => copyTree.mock.calls.map(([from, to]) => [from, to]),
    expectedCopy: [
      join(home, "simlock.avd"),
      join(avdDirectory, "sources", "baseline_saved", "simlock.avd"),
    ],
    runner,
    save: () => driver.saveSource({ ...ready, physical: false as const }),
    serial: String(ready.address),
  };
}

describe("the avd backend saveSource after a restart", () => {
  it("copies the device only once its emulator's process is gone, not when adb stops listing its serial, and waits for no other process", async () => {
    const world = await restartedWorld();
    expect(world.serial).toBe("emulator-5586");

    const saving = world.save();
    const state = promiseState(saving);
    await advanceUntil(world.clock, () => world.clock.now() >= 10_000, {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    expect(world.host.pathAnswering(world.serial)).toBeUndefined();
    expect(world.copies(), "adb lists no serial, the process still runs").toEqual([]);
    expect(state.state).toBe("pending");

    world.table.set(lasting);
    await advanceUntil(world.clock, saving, { stepMs: 1_000, withinMs: 5_000 });
    await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
    expect(world.copies()).toEqual([world.expectedCopy]);
  });

  it("saves a device whose `reboot -p` ends adb with exit 255 and nothing printed, as on API 26", async () => {
    const world = await restartedWorld((runner) => ({
      ...runner,
      run: async (command, args, options) => {
        const result = await runner.run(command, args, options);
        return args.join(" ").endsWith("shell reboot -p") ? recorded("adb", args) : result;
      },
    }));

    const saving = world.save();
    await advanceUntil(world.clock, () => world.clock.now() >= 10_000, {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    world.table.set(lasting);
    await advanceUntil(world.clock, saving, { stepMs: 1_000, withinMs: 5_000 });

    await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
    expect(world.copies()).toEqual([world.expectedCopy]);
  });

  it.each([
    ["its process is recorded", {}, /(?:shell reboot -p|emu kill)$/],
    ["no process of it is recorded", { recorded: lasting }, /(?:shell reboot -p|emu kill)$/],
    ["the driver has no process table", { withTable: false }, /(?:shell reboot -p|emu kill)$/],
    ["adb drops its serial at `emu kill` while its recorded process lives", {}, /shell reboot -p$/],
  ])(
    "makes no copy of a device whose emulator is still running after `reboot -p` and `emu kill`, when %s",
    async (_case, options, ignored) => {
      const world = await restartedWorld(
        (runner) => ({
          ...runner,
          run: async (command, args, runOptions) =>
            ignored.test(args.join(" ")) ? ok() : runner.run(command, args, runOptions),
        }),
        options,
      );

      const saving = world.save();
      const state = promiseState(saving);
      await advanceUntil(
        world.clock,
        () => state.state !== "pending" || world.copies().length > 0,
        {
          stepMs: 1_000,
          withinMs: 180_000,
        },
      );

      expect(
        world.runner.calls
          .map(({ args }) => args.slice(2).join(" "))
          .filter((sent) => sent === "shell reboot -p" || sent === "emu kill")
          .slice(0, 2),
      ).toEqual(["shell reboot -p", "emu kill"]);
      expect(world.copies(), "the emulator still runs on the disk").toEqual([]);
      await expect(saving).rejects.toMatchObject({ name: "DriverCrashError" });
    },
  );

  it("refuses the save, leaving the device as it was, when the process table cannot be read before power-off", async () => {
    const world = await restartedWorld();
    world.table.failNext(new Error("ps timed out"));

    await expect(world.save()).rejects.toMatchObject({ name: "DriverCrashError" });

    expect(world.runner.calls.map(({ args }) => args.slice(2).join(" "))).not.toContain(
      "shell reboot -p",
    );
    expect(world.copies()).toEqual([]);
  });

  it("keeps waiting, making no copy, when the process table cannot be read after power-off, and copies once a read shows its process gone", async () => {
    let failTable = (): void => undefined;
    const world = await restartedWorld((runner) => ({
      ...runner,
      run: async (command, args, options) => {
        const result = await runner.run(command, args, options);
        if (args.join(" ").endsWith("shell reboot -p")) failTable();
        return result;
      },
    }));
    failTable = () => world.table.failNext(new Error("ps timed out"));

    const saving = world.save();
    const state = promiseState(saving);
    await advanceUntil(world.clock, () => world.clock.now() >= 3_000, {
      stepMs: 1_000,
      withinMs: 3_000,
    });
    expect(world.copies(), "an unreadable table is not proof the emulator is gone").toEqual([]);
    expect(state.state).toBe("pending");

    world.table.set(lasting);
    await advanceUntil(world.clock, saving, { stepMs: 1_000, withinMs: 5_000 });
    await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
    expect(world.copies()).toEqual([world.expectedCopy]);
  });
});
