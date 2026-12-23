import { describe, expect, it } from "vitest";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { memorySourceDatabase, plantSource } from "../../testing.js";
import { driverData, plantManagedDevice, sourcesSetPath } from "../../test-slim.js";
import {
  createDriver,
  listFixture,
  listInvocation,
  plantLanguageSettings,
  plantSeedClone,
  seedUdid,
  sourcesSimctl,
  spec,
  throwawaySeedSteps,
} from "../../test-index.js";

const quick = {
  deviceTypeId: driverData.deviceTypeId,
  lineage: ["AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB"],
  runtimeId: driverData.runtimeId,
  udid: seedUdid,
};
const seedId = `planted-${seedUdid}-${driverData.runtimeId}`;
const listed = { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } };
const made = { leases: 0, settled: false, sizeBytes: 0, sourceId: "device-1" };

describe("iOS simulators ensureSeed", () => {
  it("answers the kind's fresh ready seed, or makes it as a provision would, without creating a device", async () => {
    const cases = [
      {
        name: "fresh",
        planted: { ...quick, leases: 3, settled: true, sizeBytes: 7 },
        script: [listed],
        calls: 1,
        expected: [{ leases: 3, settled: true, sizeBytes: 7, sourceId: seedId }],
      },
      {
        name: "stale: remade",
        planted: { ...quick, lineage: null },
        script: [
          listed,
          { match: sourcesSimctl("shutdown", seedUdid) },
          { match: sourcesSimctl("delete", seedUdid) },
          ...throwawaySeedSteps(),
        ],
        calls: 1,
        expected: [made],
      },
      {
        name: "none: made",
        planted: undefined,
        script: [listed, ...throwawaySeedSteps()],
        calls: 1,
        expected: [made],
      },
      {
        name: "two calls at once make one seed",
        planted: undefined,
        script: [listed, listed, ...throwawaySeedSteps()],
        calls: 2,
        expected: [made, made],
      },
    ];
    for (const { name, planted, script, calls, expected } of cases) {
      const database = await memorySourceDatabase();
      if (planted !== undefined) plantSource(database, planted);
      const runner = new ScriptedProcessRunner(script);
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      await plantSeedClone(filesystem);
      const driver = await createDriver(runner, new FakeClock(), filesystem, database);
      await plantLanguageSettings(filesystem);

      const answers = await Promise.all(
        Array.from({ length: calls }, () => driver.ensureSeed?.(spec)),
      );

      expect(answers, name).toEqual(expected);
      expect(
        runner.calls.map((call) => call.args.join(" ")),
        `${name}: only the catalog read and the make's own steps ran, no copy was cloned`,
      ).toEqual(script.map((step) => step.match.args.join(" ")));
    }
  });

  it("answers whether a provision would make a new seed now, as the provision would act, and deletes and makes nothing", async () => {
    const catalog = JSON.parse(listFixture) as {
      runtimes: { buildversion?: string; identifier: string }[];
    };
    for (const entry of catalog.runtimes) {
      if (entry.identifier === driverData.runtimeId) entry.buildversion = "23F79";
    }
    const listedWithBuild = {
      match: listInvocation,
      result: { code: 0, stderr: "", stdout: JSON.stringify(catalog) },
    };
    const cases = [
      { name: "none", planted: undefined, clone: true, needs: true },
      {
        name: "fresh",
        planted: { ...quick, leases: 3, runtimeBuild: "23F79", settled: true, sizeBytes: 7 },
        clone: true,
        needs: false,
      },
      {
        name: "its runtime's build changed",
        planted: { ...quick, runtimeBuild: "00A000" },
        clone: true,
        needs: true,
      },
      { name: "its simulator is gone from disk", planted: quick, clone: false, needs: true },
      {
        name: "a quick one without its language settings",
        planted: { ...quick, languageSettings: 0 },
        clone: true,
        needs: true,
      },
    ] as const;
    for (const { name, planted, clone, needs } of cases) {
      const database = await memorySourceDatabase();
      if (planted !== undefined) plantSource(database, planted);
      const runner = new ScriptedProcessRunner([listedWithBuild]);
      const filesystem = new MemoryFilesystem();
      await plantManagedDevice(filesystem);
      if (clone) await plantSeedClone(filesystem);
      const driver = await createDriver(runner, new FakeClock(), filesystem, database);
      await plantLanguageSettings(filesystem);
      if (!clone) await filesystem.rm(`${sourcesSetPath}/${seedUdid}`);

      const needsSeedMake = driver.needsSeedMake?.bind(driver);
      if (needsSeedMake === undefined) throw new Error("the driver offers no needsSeedMake");
      expect(await needsSeedMake(spec), name).toBe(needs);
      expect(
        runner.calls.map((call) => call.args.join(" ")),
        `${name}: only the catalog was read`,
      ).toEqual([listInvocation.args.join(" ")]);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM ios_source_data").get(),
        `${name}: no row was deleted`,
      ).toEqual({ count: planted === undefined ? 0 : 1 });
    }
  });
});
