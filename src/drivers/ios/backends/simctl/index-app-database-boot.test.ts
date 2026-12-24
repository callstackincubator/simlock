import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { appDatabaseBytes, plantBytes } from "../../testing.js";
import { deviceRoot, driverData, simctl } from "../../test-slim.js";
import { RecordingLogger, createDriver, prepareFull, scopedRunners } from "../../test-index.js";

afterEach(() => {
  scopedRunners.length = 0;
});

const csstore = "data/var/db/lsd/com.apple.LaunchServices-33554481-v2.csstore";
const otherUdid = "00000000-0000-0000-0000-0000000000cc";

type Boot = "keeps" | "rebuilds" | "removes" | "creates";

/** why: a filesystem whose `stat` of the database throws on the nth call, as a disk that fails mid-boot does. */
class FailingStat extends MemoryFilesystem {
  statCalls = 0;
  constructor(private readonly failOn: number | undefined) {
    super();
  }

  override async stat(path: string): ReturnType<MemoryFilesystem["stat"]> {
    if (path.endsWith(".csstore")) {
      this.statCalls += 1;
      if (this.statCalls === this.failOn) throw new Error("input/output error");
    }
    return super.stat(path);
  }
}

function lineFor(udid: string): string {
  return `the simulator rebuilt the app database of ${udid} (${driverData.runtimeId}); a boot on this runtime takes as long as before`;
}

describe("iOS simulators boot checks the app database", () => {
  it("a lease's boot that leaves the app database with another identity, or without it, logs once per runtime that the simulator rebuilt it, and never changes the boot's result", async () => {
    const cases: {
      readonly name: string;
      readonly boot: Boot;
      readonly before?: false;
      readonly purpose?: "recover";
      readonly failStatOn?: number;
      readonly second?: true;
      readonly lines: readonly string[];
    }[] = [
      { name: "same identity", boot: "keeps", lines: [] },
      { name: "another identity", boot: "rebuilds", lines: [lineFor(driverData.udid)] },
      { name: "a recovery boot", boot: "rebuilds", purpose: "recover", lines: [] },
      { name: "gone after the boot", boot: "removes", lines: [lineFor(driverData.udid)] },
      { name: "no database before the boot", boot: "creates", before: false, lines: [] },
      {
        name: "a second simulator of the same runtime",
        boot: "rebuilds",
        second: true,
        lines: [lineFor(driverData.udid)],
      },
      { name: "stat throws before the boot", boot: "rebuilds", failStatOn: 1, lines: [] },
      { name: "stat throws after the boot", boot: "rebuilds", failStatOn: 2, lines: [] },
    ];
    for (const attempt of cases) {
      const filesystem = new FailingStat(attempt.failStatOn);
      const bytes = appDatabaseBytes(Buffer.from("body"));
      const udids = attempt.second === true ? [driverData.udid, otherUdid] : [driverData.udid];
      const steps = (udid: string) => [
        ...(attempt.purpose === "recover"
          ? []
          : [{ match: simctl("rename", udid, driverData.name) }]),
        {
          match: simctl("boot", udid),
          onSpawn: async () => {
            const here = `${deviceRoot}/${udid}/${csstore}`;
            if (attempt.boot === "rebuilds" || attempt.boot === "removes") {
              await filesystem.rm(here);
            }
            if (attempt.boot === "rebuilds" || attempt.boot === "creates") {
              await plantBytes(filesystem, here, bytes);
            }
          },
        },
        { match: simctl("bootstatus", udid, "-b") },
        { match: simctl("listapps", udid) },
      ];
      const logger = new RecordingLogger();
      const driver = await createDriver(
        new ScriptedProcessRunner(udids.flatMap(steps)),
        new FakeClock(),
        filesystem,
        undefined,
        logger,
      );

      for (const udid of udids) {
        if (attempt.before !== false) {
          await plantBytes(filesystem, `${deviceRoot}/${udid}/${csstore}`, bytes);
        }
        const ready = await driver.makeReady(
          {
            address: udid,
            deviceId: udid,
            driverData: { ...driverData, name: driverData.name, udid },
          },
          {
            ...prepareFull,
            ...(attempt.purpose === undefined ? {} : { purpose: attempt.purpose }),
          },
        );
        expect(ready.mode, attempt.name).toBe("full");
      }

      expect(logger.warnings, attempt.name).toEqual(attempt.lines);
      if (attempt.purpose === "recover") {
        expect(filesystem.statCalls, `${attempt.name}: nothing is read`).toBe(0);
      }
    }
  });
});
