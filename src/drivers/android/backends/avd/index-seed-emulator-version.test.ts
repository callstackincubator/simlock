import { describe, expect, it } from "vitest";

import type { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import type { BoundedRunOptions, ProcessRunner } from "../../../../ports/process/index.js";
import {
  androidFilesystem,
  avdDirectory,
  binaries,
  createDriver,
  EmulatorHost,
  memoryAndroidSourceDatabase,
  ok,
  RecordingRunner,
} from "../../testing.js";

const installed = "Android emulator version 36.1.9";
const upgraded = "Android emulator version 36.5.11.0 (build_id 15261927)";

/** why: `emulator -version` prints the version built into the binary, so it answers what the binary's file holds now. */
function answeringFromTheBinary(
  filesystem: MemoryFilesystem,
  failing: { versions: boolean },
): ProcessRunner {
  const host = new EmulatorHost(filesystem).runner();
  return {
    ...host,
    run: async (command: string, args: readonly string[], options: BoundedRunOptions) => {
      if (command !== binaries.emulator || args[0] !== "-version") {
        return host.run(command, args, options);
      }
      if (failing.versions) throw new Error("emulator: crashed");
      return ok(await filesystem.readFile(binaries.emulator));
    },
  };
}

describe("the avd backend emulator version", () => {
  it("runs `emulator -version` once per emulator binary, whichever of a lease, a listing or a baseline save asks, judges sources by the new version once the binary is replaced, runs it again for a replacement of any one of its size, modification time or identity, and keeps no run that failed, and lists the sources with the version unjudged when the emulator is missing", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.writeFileAtomic(binaries.emulator, installed);
    const failing = { versions: false };
    const runner = new RecordingRunner(answeringFromTheBinary(filesystem, failing));
    const driver = await createDriver(filesystem, runner, {
      database: await memoryAndroidSourceDatabase(),
      ids: ["one", "two", "three", "four", "five", "six", "seven"],
    });
    const spec = await driver.resolveSpec({
      model: "Pixel 5",
      osVersion: "34",
      platform: "android",
    });
    const runs: Record<string, number> = {};
    const counting = async <Result>(step: string, act: () => Promise<Result>): Promise<Result> => {
      const before = runner.calls.length;
      const result = await act();
      runs[step] = runner.calls
        .slice(before)
        .filter(
          ({ args, command }) => command === binaries.emulator && args[0] === "-version",
        ).length;
      return result;
    };

    const first = await counting("the lease that makes the seed", () => driver.provision(spec));
    await counting("a second lease", () => driver.provision(spec));
    const [seed] = await counting("a listing", () => driver.listSources());
    // why: a saved device is typed by its own AVD's config, which the fake `avdmanager` writes only as far as RAM.
    await filesystem.writeFileAtomic(
      `${avdDirectory}/${first.deviceId}/simlock.avd/config.ini`,
      "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\nhw.ramSize=2048\n",
    );
    const ready = await driver.makeReady(first);
    const baseline = await counting("a baseline save", () =>
      driver.saveSource({ ...ready, physical: false as const }),
    );
    await counting("a lease of the baseline", () =>
      driver.provision(spec, { source: baseline.sourceId }),
    );

    await filesystem.writeFileAtomic(binaries.emulator, upgraded);
    const stale = await counting("a listing after the upgrade", () => driver.listSources());
    await counting("a lease after the upgrade", () => driver.provision(spec));

    const staleReason = `emulator changed from ${installed} to ${upgraded}`;
    expect(
      stale.map((source) => [source.id, source.staleReason]).sort(),
      "both sources were made by the replaced emulator",
    ).toEqual(
      [
        [seed?.id, staleReason],
        [baseline.sourceId, staleReason],
      ].sort(),
    );
    const seeds = (await driver.listSources()).filter((source) => source.kind === "seed");
    expect(
      seeds.map((source) => [source.id === seed?.id, source.staleReason]),
      "the lease after the upgrade made the seed again",
    ).toEqual([[false, undefined]]);
    const replacements: [string, () => Promise<void>][] = [
      [
        "same size, another modification time",
        async () => {
          filesystem.defineAttributes(binaries.emulator, { modifiedAtMs: 5_000 });
        },
      ],
      [
        "same modification time, another size",
        async () => {
          await filesystem.writeFileInPlace(binaries.emulator, `${upgraded} `, { mode: 0o755 });
        },
      ],
      [
        "same size and modification time, another file",
        async () => {
          const contents = await filesystem.readFile(binaries.emulator);
          await filesystem.rm(binaries.emulator);
          await filesystem.writeFileAtomic(binaries.emulator, contents);
          filesystem.defineAttributes(binaries.emulator, { modifiedAtMs: 5_000 });
        },
      ],
    ];
    const afterReplacements: Record<string, number> = {};
    for (const [name, replace] of replacements) {
      await replace();
      await counting(name, () => driver.listSources());
      await counting(`${name}, asked again`, () => driver.listSources());
      afterReplacements[name] = runs[name] ?? -1;
      afterReplacements[`${name}, asked again`] = runs[`${name}, asked again`] ?? -1;
    }

    failing.versions = true;
    await filesystem.writeFileAtomic(binaries.emulator, `${upgraded}  `);
    await expect(driver.listSources(), "the run that fails").rejects.toThrow();
    failing.versions = false;
    await counting("a listing after the failed run", () => driver.listSources());

    expect(afterReplacements).toEqual({
      "same size, another modification time": 1,
      "same size, another modification time, asked again": 0,
      "same modification time, another size": 1,
      "same modification time, another size, asked again": 0,
      "same size and modification time, another file": 1,
      "same size and modification time, another file, asked again": 0,
    });
    expect(runs["a listing after the failed run"], "a failed run is not kept").toBe(1);
    expect(runs).toMatchObject({
      "the lease that makes the seed": 1,
      "a second lease": 0,
      "a listing": 0,
      "a baseline save": 0,
      "a lease of the baseline": 0,
      "a listing after the upgrade": 1,
      "a lease after the upgrade": 0,
    });
    const before = (await driver.listSources()).map((source) => source.id).sort();
    await filesystem.rm(binaries.emulator);
    const unjudged = await driver.listSources();
    expect(
      unjudged.map((source) => source.id).sort(),
      "a missing emulator leaves every source listed",
    ).toEqual(before);
    expect(
      unjudged.map((source) => source.staleReason),
      "a missing emulator leaves its version unjudged, so no source is stale for it",
    ).toEqual(unjudged.map(() => undefined));
  });
});
