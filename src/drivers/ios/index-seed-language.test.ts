import { describe, expect, it } from "vitest";
import { FakeClock, MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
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

describe("IosSimctlDriver seed make, language settings", () => {
  it("a seed's make reads the first boot's language settings until they hold the key, then shuts the throwaway down and turns the row ready with 1 and nothing logged", async () => {
    const cases = [{ name: "the key is there at the first read", plant: true, timers: 0 }];
    for (const { name, plant, timers } of cases) {
      const database = await memorySourceDatabase();
      const runner = new ScriptedProcessRunner([listed, ...throwawaySeedSteps()]);
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await plantSeedClone(filesystem);
      const clock = new FakeClock();
      const logger = new RecordingLogger();
      const driver = await createDriver(runner, clock, filesystem, database, logger);
      if (plant) await plantLanguageSettings(filesystem);

      await driver.ensureSeed?.(spec);

      expect(clock.pendingTimerCount, `${name}: no timer`).toBe(timers);
      expect(
        database.prepare("SELECT state, language_settings FROM ios_source_data").all(),
        name,
      ).toEqual([{ language_settings: 1, state: "ready" }]);
      expect(logger.warnings, name).toEqual([]);
    }
  });
});
