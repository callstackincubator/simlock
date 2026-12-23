import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { ProcessRunner } from "../../../../ports/process/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../../../ports/logging/index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { avdDirectory, createDriver } from "../../testing.js";
import { seedWorld } from "../../test-seed-world.js";

/** why: Android answers these from memory and writes the file later, so `sync` cannot flush the change and `reboot -p` drops it: a setting 200 ms after the put (AOSP `SettingsState.WRITE_SETTINGS_DELAY_MILLIS`), an app's enabled state up to 10 s after the change (`PackageManagerService.WRITE_SETTINGS_DELAY`). Both were lost on an API 36 emulator (#2749, #2782). */
const PENDING_WRITES = [
  {
    change: "a setting put",
    event: "settings-0-0",
    file: "settings_global.xml",
    writtenAfterMs: 200,
  },
  {
    change: "an app disabled",
    event: "package-user-0",
    file: "package-restrictions.xml",
    writtenAfterMs: 10_000,
  },
];

/** why: a save of a device whose guest writes its file `writtenAfterMs` after the change and logs it as `event`; until then it reports only its other files, so a save that does not wait for this one loses the change. */
async function savingWithPendingWrite({
  event,
  file,
  writtenAfterMs,
}: {
  readonly event: string;
  readonly file: string;
  readonly writtenAfterMs: number;
}) {
  const world = await seedWorld();
  const provisioned = await world.driver.provision(world.spec);
  const avd = join(avdDirectory, provisioned.deviceId, "simlock.avd");
  // why: a saved device is typed by its own AVD's config, which the fake `avdmanager` writes only as far as RAM.
  await world.filesystem.writeFileAtomic(
    join(avd, "config.ini"),
    "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\nhw.ramSize=2048\n",
  );
  const ready = await world.driver.makeReady(provisioned);
  const fileOnDisk = join(avd, file);
  await world.filesystem.writeFileAtomic(fileOnDisk, "before");
  const changedAt = world.clock.now();
  const inner = world.host.runner();
  const guest: ProcessRunner = {
    ...inner,
    run: async (command, args, options) => {
      const written = world.clock.now() - changedAt >= writtenAfterMs;
      if (written) await world.filesystem.writeFileAtomic(fileOnDisk, "before changed");
      const answer = await inner.run(command, args, options);
      return args.join(" ").endsWith("logcat -b events -d -v raw -s commit_sys_config_file") &&
        !written
        ? { ...answer, stdout: answer.stdout.replace(`[${event},1]\n`, "") }
        : answer;
    },
  };
  const sink = new MemoryLogSink();
  const driver = await createDriver(world.filesystem, guest, {
    clock: world.clock,
    database: world.database,
    ids: ["saved"],
    logger: new JsonLinesLogger({ clock: world.clock, sink }),
    processTable: world.table,
  });
  const saving = driver.saveSource({ ...ready, physical: false as const });
  await advanceUntil(world.clock, saving, { stepMs: 500, withinMs: 120_000 });
  const saved = () =>
    world.filesystem.readFile(join(avdDirectory, "sources", "baseline_saved", "simlock.avd", file));
  const warnings = () =>
    sink.records.filter((record) => record.level === "warn").map((record) => record.message);
  return { saved, saving, warnings };
}

describe("AndroidDriver saveSource with a change the guest has not written yet", () => {
  it.each(PENDING_WRITES)(
    "keeps $change just before the save when the guest writes it to its disk $writtenAfterMs ms later",
    async ({ event, file, writtenAfterMs }) => {
      const { saved, saving, warnings } = await savingWithPendingWrite({
        event,
        file,
        writtenAfterMs,
      });

      await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
      expect(await saved()).toBe("before changed");
      expect(warnings().filter((message) => message.includes("did not report writing"))).toEqual(
        [],
      );
    },
  );

  it("saves anyway and warns when the guest reports no write within 60 s", async () => {
    const { saved, saving, warnings } = await savingWithPendingWrite({
      event: "settings-0-0",
      file: "settings_global.xml",
      writtenAfterMs: 600_000,
    });

    await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
    expect(await saved()).toBe("before");
    expect(warnings()).toEqual(
      expect.arrayContaining([expect.stringContaining("did not report writing settings-0-0")]),
    );
  });
});
