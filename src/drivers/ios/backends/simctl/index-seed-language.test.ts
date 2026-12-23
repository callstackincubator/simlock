import { describe, expect, it } from "vitest";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { memorySourceDatabase } from "../../testing.js";
import { driverData, plantManagedDevice } from "../../test-slim.js";
import {
  RecordingLogger,
  copyCreate,
  createDriver,
  listFixture,
  listInvocation,
  plantLanguageSettings,
  plantSeedClone,
  seededDatabase,
  sourcesSimctl,
  spec,
  throwawaySeedSteps,
  throwawayUdid,
} from "../../test-index.js";

const listed = { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } };

/** why: a read of the settings file that throws, as a file the first boot is writing at that moment can. */
class UnreadableSettings extends MemoryFilesystem {
  unreadable = false;

  override async stat(path: string): ReturnType<MemoryFilesystem["stat"]> {
    if (this.unreadable && path.endsWith(".GlobalPreferences.plist")) throw new Error("EIO");
    return super.stat(path);
  }
}

type Plant = "key" | "bare" | "similar" | "empty" | "unreadable" | "readable";

async function apply(filesystem: UnreadableSettings, plant: Plant): Promise<void> {
  if (plant === "unreadable") filesystem.unreadable = true;
  else if (plant === "readable") filesystem.unreadable = false;
  else if (plant === "key") await plantLanguageSettings(filesystem);
  else {
    const contents = { bare: "bplist00", empty: "", similar: "bplist00\u0000AppleLanguages\u0000" };
    await plantLanguageSettings(filesystem, { contents: contents[plant] });
  }
}

interface MadeSeed {
  readonly state: { readonly state: "pending" | "fulfilled" | "rejected" };
  readonly shutdownTimes: readonly number[];
  readonly clock: FakeClock;
  readonly database: Awaited<ReturnType<typeof memorySourceDatabase>>;
  readonly logger: RecordingLogger;
}

/** why: the make runs on a fake clock moved 50 ms at a time; what a time plants is in place before the clock reaches it, so the read at that time sees it. */
async function drive(
  state: MadeSeed["state"],
  clock: FakeClock,
  filesystem: UnreadableSettings,
  at: Readonly<Record<number, readonly Plant[]>>,
): Promise<void> {
  for (const plant of at[0] ?? []) await apply(filesystem, plant);
  for (let step = 0; step < 500 && state.state === "pending"; step += 1) {
    // why: the make's steps and its read run on the event loop, so each turn of time lets them all settle before the clock moves.
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (state.state !== "pending") break;
    for (const plant of at[clock.now() + 50] ?? []) await apply(filesystem, plant);
    clock.advance(50);
  }
}

/** why: a seed made as a lease or `simlock seed` makes it, on a fake clock moved 50 ms at a time; what a time plants is in place before the clock reaches it, so the read at that time sees it. */
async function makeSeed(
  at: Readonly<Record<number, readonly Plant[]>>,
  plantAtShutdown: readonly Plant[] = [],
): Promise<MadeSeed> {
  const database = await memorySourceDatabase();
  const clock = new FakeClock();
  const filesystem = new UnreadableSettings();
  const shutdownTimes: number[] = [];
  const runner = new ScriptedProcessRunner([
    listed,
    ...throwawaySeedSteps().map((step) =>
      step.match.args.at(-2) === "shutdown"
        ? {
            ...step,
            onSpawn: async () => {
              shutdownTimes.push(clock.now());
              for (const plant of plantAtShutdown) await apply(filesystem, plant);
            },
          }
        : step,
    ),
  ]);
  await plantManagedDevice(filesystem);
  await plantSeedClone(filesystem);
  const logger = new RecordingLogger();
  const driver = await createDriver(runner, clock, filesystem, database, logger);

  const state = promiseState(driver.ensureSeed?.(spec) as Promise<unknown>);
  await drive(state, clock, filesystem, at);
  return { clock, database, logger, shutdownTimes, state };
}

const staleUdid = "00000000-0000-0000-0000-0000000000cc";
const plantedLineage = ["AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB"];
const plantedId = `planted-${staleUdid}-${driverData.runtimeId}`;

/** why: one provision of the kind over a planted source, driven on a fake clock; `remade` scripts the stale seed's deletion and a new make before the copy. */
async function provisionOver(options: {
  readonly planted: Parameters<typeof seededDatabase>[0];
  readonly key: boolean | undefined;
  readonly remade: boolean;
}) {
  const baseline = options.planted?.kind === "baseline";
  const database = await seededDatabase({
    lineage: plantedLineage,
    udid: staleUdid,
    ...options.planted,
  });
  const clock = new FakeClock();
  const runner = new ScriptedProcessRunner([
    ...Array.from({ length: baseline ? 2 : 1 }, () => listed),
    ...(options.remade
      ? [
          { match: sourcesSimctl("shutdown", staleUdid) },
          { match: sourcesSimctl("delete", staleUdid) },
          ...throwawaySeedSteps(),
        ]
      : []),
    { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${driverData.udid}\n` } },
  ]);
  const filesystem = new UnreadableSettings();
  await plantManagedDevice(filesystem);
  await plantSeedClone(filesystem);
  const logger = new RecordingLogger();
  const driver = await createDriver(runner, clock, filesystem, database, logger);
  await driver.resolveSpec({ model: "iPhone 16", osVersion: "26.5", platform: "ios" });

  const device = driver.provision(spec, baseline ? { source: plantedId } : undefined);
  const state = promiseState(device);
  await drive(state, clock, filesystem, options.key === true ? { 0: ["key"] } : {});
  return { database, device, logger, state };
}

describe("iOS simulators seed make, language settings", () => {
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
        name: "the file is there without the key (one that only starts like it), then with it",
        at: { 0: ["bare"], 250: ["similar"], 500: ["key"] },
        shutdownAt: 500,
      },
      {
        name: "the key appears at 700 ms, between two reads, and is seen at the next read, 750",
        at: { 700: ["key"] },
        shutdownAt: 750,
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
      const made = await makeSeed(at);

      expect(made.state.state, `${name}: the make ended`).toBe("fulfilled");
      expect(made.shutdownTimes, `${name}: shutdown followed the read that saw the key`).toEqual([
        shutdownAt,
      ]);
      expect(made.clock.pendingTimerCount, `${name}: no timer is left`).toBe(0);
      expect(
        made.database.prepare("SELECT state, language_settings FROM ios_source_data").all(),
        name,
      ).toEqual([{ language_settings: 1, state: "ready" }]);
      expect(made.logger.warnings, name).toEqual([]);
    }
  });

  it("a seed's make that finds no key in the first boot's language settings 20,000 ms after its first read shuts the throwaway down, turns the row ready with 0 and logs one warn line", async () => {
    const cases: readonly {
      readonly name: string;
      readonly at: Readonly<Record<number, readonly Plant[]>>;
      readonly atShutdown?: readonly Plant[];
    }[] = [
      { name: "the file never appears", at: {} },
      { name: "the file is there without the key the whole time", at: { 0: ["bare"] } },
      { name: "every read throws", at: { 0: ["key", "unreadable"] } },
      { name: "the key appears only after the 20,000 ms", at: {}, atShutdown: ["key"] },
    ];
    for (const { name, at, atShutdown } of cases) {
      const made = await makeSeed(at, atShutdown);

      expect(made.state.state, `${name}: the make ended`).toBe("fulfilled");
      expect(made.shutdownTimes, `${name}: shutdown followed the last read`).toEqual([20_000]);
      expect(
        made.database.prepare("SELECT state, language_settings FROM ios_source_data").all(),
        name,
      ).toEqual([{ language_settings: 0, state: "ready" }]);
      expect(made.logger.warnings, name).toEqual([
        "the first boot of seed device-1 did not save its language settings in 20000 ms; its copies boot slower, and the next lease of its kind makes the seed again",
      ]);
    }
  });

  it("a provision of a kind whose ready quick seed has 0 makes the seed again as a first make does, saving 1 or 2, and copies a seed with 2, 1 or null, a settled one and a baseline", async () => {
    const remadeLineage = [throwawayUdid.toUpperCase()];
    const slower =
      "the first boot of seed device-1 did not save its language settings in 20000 ms; its copies boot slower";
    const cases: readonly {
      readonly name: string;
      readonly planted: Parameters<typeof seededDatabase>[0];
      readonly key?: boolean;
      readonly remade: boolean;
      readonly rows: readonly Record<string, unknown>[];
      readonly warnings?: readonly string[];
    }[] = [
      {
        name: "quick, 0, the new make finds the key",
        planted: { languageSettings: 0 },
        key: true,
        remade: true,
        rows: [{ kind: "seed", language_settings: 1, source_id: "device-1" }],
      },
      {
        name: "quick, 0, the new make does not",
        planted: { languageSettings: 0 },
        remade: true,
        rows: [{ kind: "seed", language_settings: 2, source_id: "device-1" }],
        warnings: [slower],
      },
      {
        name: "quick, 2",
        planted: { languageSettings: 2 },
        remade: false,
        rows: [{ kind: "seed", language_settings: 2, source_id: plantedId }],
      },
      {
        name: "quick, 1",
        planted: { languageSettings: 1 },
        remade: false,
        rows: [{ kind: "seed", language_settings: 1, source_id: plantedId }],
      },
      {
        name: "quick, null",
        planted: {},
        remade: false,
        rows: [{ kind: "seed", language_settings: null, source_id: plantedId }],
      },
      {
        name: "settled, null",
        planted: { settled: true },
        remade: false,
        rows: [{ kind: "seed", language_settings: null, source_id: plantedId }],
      },
      {
        name: "a baseline, null",
        planted: { kind: "baseline" },
        remade: false,
        rows: [{ kind: "baseline", language_settings: null, source_id: plantedId }],
      },
    ];
    for (const { name, planted, key, remade, rows, warnings } of cases) {
      const { database, device, logger, state } = await provisionOver({ key, planted, remade });

      expect(
        state.state === "rejected" ? await device.catch(String) : state.state,
        `${name}: the provision ended`,
      ).toBe("fulfilled");
      expect(
        ((await device).driverData as { lineage?: readonly string[] }).lineage,
        `${name}: the copy is of the ${remade ? "new" : "planted"} source`,
      ).toEqual(remade ? remadeLineage : plantedLineage);
      expect(
        database.prepare("SELECT source_id, kind, language_settings FROM ios_source_data").all(),
        name,
      ).toEqual(rows);
      expect(logger.warnings, name).toEqual(warnings ?? []);
    }
  });
});
