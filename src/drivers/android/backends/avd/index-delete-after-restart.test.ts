import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import type { ProcessResult, ProcessRunner } from "../../../../ports/process/index.js";
import type { ProcessEntry } from "../../../../ports/supervision/index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { avdDirectory, createDriver } from "../../testing.js";
import { type SeedWorld, seedWorld, sources, stepSettle } from "../../test-seed-world.js";

const serial = "emulator-5586";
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
/** why: what outlives the stopped emulator: another lease's emulator, and on Windows the console wrapper of this one (#1759), and an emulator whose port only begins with this one's. */
const lasting = [
  entry(
    9_004,
    "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd simlock -port 55860 -no-snapshot-save -grpc 56860",
  ),
  entry(
    9_002,
    "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd simlock -port 5588 -no-snapshot-save -grpc 8588",
  ),
  entry(9_003, "conhost.exe --headless emulator.exe -avd simlock -port 5586 -no-snapshot-save"),
];

/** why: the daemon after a restart: a driver with no process handle, on a clock of its own so the old driver's timers stay where that daemon died. */
async function restarted(
  world: SeedWorld,
  runner: (host: ProcessRunner) => ProcessRunner = (host) => host,
) {
  expect(world.host.pathAnswering(serial), "the emulator outlived the daemon").toBeDefined();
  world.table.set([qemu, ...lasting]);
  const clock = new FakeClock();
  const driver = await createDriver(world.filesystem, runner(world.host.runner()), {
    clock,
    database: world.database,
    processTable: world.table,
  });
  return { clock, driver };
}

async function runningDevice(runner?: (host: ProcessRunner) => ProcessRunner) {
  const world = await seedWorld();
  const device = await world.driver.makeReady(await world.driver.provision(world.spec));
  expect(device.address).toBe(serial);
  return {
    ...(await restarted(world, runner)),
    device,
    folder: join(avdDirectory, device.deviceId),
    world,
  };
}

/** why: a settle the old daemon was running when it died leaves a source folder with a booted emulator on it. */
async function runningLeftoverSource() {
  const world = await seedWorld();
  void world.driver.settleSeed?.("seed_two", { signal: new AbortController().signal });
  await stepSettle(world, 5);
  return { ...(await restarted(world)), folder: `${sources}/seed_three`, world };
}

const routes = {
  destroy: async () => {
    const running = await runningDevice();
    return { ...running, remove: () => running.driver.destroy(running.device) };
  },
  "shutdown, then destroy": async () => {
    const running = await runningDevice();
    const remove = async () => {
      await running.driver.shutdown(running.device);
      await running.driver.destroy(running.device);
    };
    return { ...running, remove };
  },
  "sweep of a leftover source": async () => {
    const running = await runningLeftoverSource();
    return { ...running, remove: () => running.driver.listSources() };
  },
};

describe("the avd backend deletes after a restart", () => {
  it("keeps the AVD folder until the emulator's process is gone, not until adb stops listing its serial, and waits for no other process", async () => {
    const whileRunning: Record<string, unknown> = {};
    const onceGone: Record<string, unknown> = {};
    for (const [route, start] of Object.entries(routes)) {
      const { clock, folder, remove, world } = await start();
      const removing = remove();
      const state = promiseState(removing);
      await advanceUntil(clock, () => clock.now() >= 10_000, { stepMs: 1_000, withinMs: 10_000 });
      whileRunning[route] = {
        folderKept: await world.filesystem.exists(folder),
        listedByAdb: world.host.pathAnswering(serial) !== undefined,
        state: state.state,
      };

      world.table.set(lasting);
      await advanceUntil(clock, () => state.state !== "pending", {
        stepMs: 1_000,
        withinMs: 5_000,
      });
      onceGone[route] = {
        folderKept: await world.filesystem.exists(folder),
        state: state.state,
      };
    }

    const kept = { folderKept: true, listedByAdb: false, state: "pending" };
    expect(whileRunning, "adb lists no serial, the process still runs").toEqual({
      destroy: kept,
      "shutdown, then destroy": kept,
      "sweep of a leftover source": kept,
    });
    const deleted = { folderKept: false, state: "fulfilled" };
    expect(onceGone, "the process is gone").toEqual({
      destroy: deleted,
      "shutdown, then destroy": deleted,
      "sweep of a leftover source": deleted,
    });
  });

  it("refuses to delete the AVD of an emulator adb no longer lists whose process does not exit, and a retry deletes it only once that process is gone", async () => {
    const { clock, device, driver, folder, world } = await runningDevice();
    const kept = () => world.filesystem.exists(folder);

    const refused = driver.destroy(device);
    const first = promiseState(refused);
    await advanceUntil(clock, () => first.state !== "pending", {
      stepMs: 1_000,
      withinMs: 200_000,
    });
    expect(world.host.pathAnswering(serial)).toBeUndefined();
    expect(await kept(), "the process still runs on the folder").toBe(true);
    await expect(refused).rejects.toThrow("did not exit");

    const retry = driver.destroy(device);
    const second = promiseState(retry);
    const retriedAt = clock.now();
    await advanceUntil(clock, () => clock.now() >= retriedAt + 10_000, {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    expect({ kept: await kept(), state: second.state }, "the retry finds no serial").toEqual({
      kept: true,
      state: "pending",
    });

    world.table.set(lasting);
    await advanceUntil(clock, () => second.state !== "pending", {
      stepMs: 1_000,
      withinMs: 5_000,
    });
    await expect(retry).resolves.toBeUndefined();
    expect(await kept()).toBe(false);
  });

  it("counts a process table that cannot be read as the emulator still running, before the kill and while waiting", async () => {
    const before = await runningDevice();
    before.world.table.failNext(new Error("ps timed out"));
    await expect(before.driver.destroy(before.device)).rejects.toThrow(
      "the process table could not be read",
    );
    expect(
      {
        folderKept: await before.world.filesystem.exists(before.folder),
        stillListed: before.world.host.pathAnswering(serial) !== undefined,
      },
      "nothing is stopped or deleted on a table that cannot be read",
    ).toEqual({ folderKept: true, stillListed: true });

    const { clock, device, driver, folder, world } = await runningDevice();
    const removing = driver.destroy(device);
    const state = promiseState(removing);
    await advanceUntil(clock, () => world.host.pathAnswering(serial) === undefined, {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    world.table.failNext(new Error("ps timed out"));
    await advanceUntil(clock, () => state.state !== "pending", {
      stepMs: 1_000,
      withinMs: 200_000,
    });
    expect(await world.filesystem.exists(folder), "the table cannot say the process is gone").toBe(
      true,
    );
    await expect(removing).rejects.toThrow("did not exit");
  });

  describe.each(["shutdown", "destroy"] as const)(
    "%s, when the serial answers otherwise once the process table was read (#2925)",
    (verb) => {
      const foreign = "/users/own/.android/avd/Pixel.avd";
      const answered = (stdout: string) => ({ code: 0, stderr: "", stdout });
      const unanswered = { code: null, endedBy: "timeout" as const, stderr: "", stdout: "" };

      /** why: a read can take over a minute on a busy Mac, so `probe` and `listed` say what adb answers after the first one; `undefined` leaves it to the host. */
      async function afterTheRead(answers: {
        readonly probe: () => ProcessResult | undefined;
        readonly listed?: () => string | undefined;
      }) {
        let read = false;
        const kills: string[] = [];
        const running = await runningDevice((host) => ({
          run: async (command, args, options) => {
            const sent = args.slice(2).join(" ");
            if (sent === "emu kill") kills.push(args.join(" "));
            const probed = read && sent === "emu avd path" ? answers.probe() : undefined;
            const listed = read && args.join(" ") === "devices" ? answers.listed?.() : undefined;
            if (listed !== undefined) return answered(`List of devices attached\n${listed}`);
            return probed ?? host.run(command, args, options);
          },
          spawn: (...call) => host.spawn(...call),
          spawnStreaming: (...call) => host.spawnStreaming(...call),
        }));
        const { clock, device, driver, folder, world } = running;
        await world.filesystem.mkdirp(foreign);
        const list = world.table.list.bind(world.table);
        world.table.list = async (options) => {
          const entries = await list(options);
          read = true;
          return entries;
        };
        return {
          ending: () => driver[verb](device),
          folderKept: () => world.filesystem.exists(folder),
          kills,
          processGone: () => world.table.set(lasting),
          retry: () => driver.destroy(device),
          runs: (ended: () => boolean, withinMs: number) =>
            advanceUntil(clock, ended, { stepMs: 1_000, withinMs }),
          waits: async (milliseconds: number) => {
            const until = clock.now() + milliseconds;
            await advanceUntil(clock, () => clock.now() >= until, {
              stepMs: 1_000,
              withinMs: milliseconds,
            });
          },
        };
      }

      it.each([
        ["another emulator took it", { probe: () => answered(`${foreign}\nOK\n`) }],
        ["its emulator left adb", { listed: () => "", probe: () => unanswered }],
      ])("%s: sends no `emu kill`, and waits for its own process only", async (_case, answers) => {
        const device = await afterTheRead(answers);
        const ending = device.ending();
        const state = promiseState(ending);

        await device.waits(10_000);
        expect(state.state, "its own process still runs").toBe("pending");
        expect(await device.folderKept()).toBe(true);

        device.processGone();
        await device.runs(() => state.state !== "pending", 5_000);
        await expect(ending).resolves.toBeUndefined();
        expect(device.kills).toEqual([]);
        expect(await device.folderKept()).toBe(verb === "shutdown");
      });

      it.each([
        ["", undefined],
        [" while adb lists it offline", "emulator-5586\toffline\n"],
      ])(
        "its own emulator misses one probe%s: it is asked again, stopped once and waited for",
        async (_case, listed) => {
          let misses = 1;
          const device = await afterTheRead({
            listed: () => (device.kills.length === 0 ? listed : undefined),
            probe: () => (misses-- > 0 ? unanswered : undefined),
          });
          const ending = device.ending();
          const state = promiseState(ending);

          await device.runs(() => device.kills.length > 0, 10_000);
          device.processGone();
          await device.runs(() => state.state !== "pending", 5_000);

          await expect(ending).resolves.toBeUndefined();
          expect(device.kills).toEqual(["-s emulator-5586 emu kill"]);
        },
      );

      it.each([
        ["never answers", unanswered],
        ["names a folder that cannot be resolved", answered("/unreadable/simlock.avd\nOK\n")],
        ["answers an error", answered("KO: not ready\n")],
      ])(
        "it %s: fails within 30 s with no `emu kill`, and a retry that finds no serial still waits for its process",
        async (_case, probe) => {
          let listed: string | undefined;
          const device = await afterTheRead({ listed: () => listed, probe: () => probe });
          const ending = device.ending();
          const state = promiseState(ending);

          await device.runs(() => state.state !== "pending", 30_000);
          await expect(ending).rejects.toThrow(
            "could not tell which AVD the emulator on emulator-5586 runs",
          );
          expect(await device.folderKept()).toBe(true);

          listed = "";
          const retry = device.retry();
          const retried = promiseState(retry);
          await device.waits(10_000);
          expect(retried.state, "its process still runs").toBe("pending");
          device.processGone();
          await device.runs(() => retried.state !== "pending", 5_000);
          await expect(retry).resolves.toBeUndefined();
          expect(device.kills).toEqual([]);
        },
      );
    },
  );

  it("deletes the AVD folder of a device whose emulator is gone from the process table", async () => {
    const { clock, device, driver, folder, world } = await runningDevice();
    world.table.set(lasting);
    const removing = driver.destroy(device);
    const state = promiseState(removing);
    await advanceUntil(clock, () => state.state !== "pending", {
      stepMs: 1_000,
      withinMs: 10_000,
    });
    await expect(removing).resolves.toBeUndefined();
    expect(await world.filesystem.exists(folder)).toBe(false);
  });
});
