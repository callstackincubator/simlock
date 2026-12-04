import { describe, expect, it } from "vitest";
import { FakeClock, MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
import { promiseState } from "../../test-support/promise-state.js";
import { memorySourceDatabase } from "./testing.js";
import { plantManagedDevice } from "./test-slim.js";
import {
  RecordingLogger,
  createDriver,
  listFixture,
  listInvocation,
  plantLanguageSettings,
  plantSeedClone,
  spec,
  throwawaySeedSteps,
} from "./test-index.js";

const listed = { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } };

/** why: a read of the settings file that throws, as a file the first boot is writing at that moment can. */
class UnreadableSettings extends MemoryFilesystem {
  unreadable = false;

  override async stat(path: string): ReturnType<MemoryFilesystem["stat"]> {
    if (this.unreadable && path.endsWith(".GlobalPreferences.plist")) throw new Error("EIO");
    return super.stat(path);
  }
}

type Plant = "key" | "bare" | "empty" | "unreadable" | "readable";

async function apply(filesystem: UnreadableSettings, plant: Plant): Promise<void> {
  if (plant === "unreadable") filesystem.unreadable = true;
  else if (plant === "readable") filesystem.unreadable = false;
  else if (plant === "key") await plantLanguageSettings(filesystem);
  else await plantLanguageSettings(filesystem, { contents: plant === "bare" ? "bplist00" : "" });
}

describe("IosSimctlDriver seed make, language settings", () => {
  it("a seed's make reads the first boot's language settings every 250 ms until they hold the key, then shuts the throwaway down and turns the row ready with 1 and nothing logged", async () => {
    const cases: readonly {
      readonly name: string;
      readonly at: Readonly<Record<number, readonly Plant[]>>;
      readonly shutdownAt: number;
    }[] = [
      { name: "the key is there at the first read", at: { 0: ["key"] }, shutdownAt: 0 },
      {
        name: "the file is missing, then there with the key at the fourth read",
        at: { 750: ["key"] },
        shutdownAt: 750,
      },
      {
        name: "the file is there without the key, then with it",
        at: { 0: ["bare"], 500: ["key"] },
        shutdownAt: 500,
      },
      {
        name: "the file is empty, then holds the key",
        at: { 0: ["empty"], 250: ["key"] },
        shutdownAt: 250,
      },
      {
        name: "one read throws and the next succeeds",
        at: { 0: ["key", "unreadable"], 250: ["readable"] },
        shutdownAt: 250,
      },
    ];
    for (const { name, at, shutdownAt } of cases) {
      const database = await memorySourceDatabase();
      const clock = new FakeClock();
      const shutdownTimes: number[] = [];
      const runner = new ScriptedProcessRunner([
        listed,
        ...throwawaySeedSteps().map((step) =>
          step.match.args.at(-2) === "shutdown"
            ? { ...step, onSpawn: () => void shutdownTimes.push(clock.now()) }
            : step,
        ),
      ]);
      const filesystem = new UnreadableSettings();
      await plantManagedDevice(filesystem);
      await plantSeedClone(filesystem);
      const logger = new RecordingLogger();
      const driver = await createDriver(runner, clock, filesystem, database, logger);

      const make = driver.ensureSeed?.(spec);
      const state = promiseState(make as Promise<unknown>);
      // why: what a time plants is in place before the clock reaches it, so the read at that time sees it.
      for (const plant of at[0] ?? []) await apply(filesystem, plant);
      for (let step = 0; step < 100 && state.state === "pending"; step += 1) {
        // why: the make's steps and its read run on the event loop, so each turn of time lets them all settle before the clock moves.
        for (let turn = 0; turn < 20; turn += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (state.state !== "pending") break;
        for (const plant of at[clock.now() + 250] ?? []) await apply(filesystem, plant);
        clock.advance(250);
      }

      expect(state.state, `${name}: the make ended`).toBe("fulfilled");
      expect(shutdownTimes, `${name}: shutdown followed the read that saw the key`).toEqual([
        shutdownAt,
      ]);
      expect(clock.pendingTimerCount, `${name}: no timer is left`).toBe(0);
      expect(
        database.prepare("SELECT state, language_settings FROM ios_source_data").all(),
        name,
      ).toEqual([{ language_settings: 1, state: "ready" }]);
      expect(logger.warnings, name).toEqual([]);
    }
  });
});
