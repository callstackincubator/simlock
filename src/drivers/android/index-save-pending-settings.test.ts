import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { ProcessRunner } from "../../ports/process/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { avdDirectory, createDriver } from "./testing.js";
import { seedWorld } from "./test-seed-world.js";

/** why: Android's SettingsProvider answers `settings put` from memory and writes the file later: 200 ms after the change, held off to 2 s at most while more changes arrive (AOSP `SettingsState.MAX_WRITE_SETTINGS_DELAY_MILLIS`). `sync` cannot flush it and `reboot -p` drops it. */
const GUEST_WRITE_DELAY_MS = 2_000;

describe("AndroidDriver saveSource with a setting the guest has not written yet", () => {
  it("keeps a setting put just before the save when the guest writes it to its disk up to 2 s after the put", async () => {
    const world = await seedWorld();
    const provisioned = await world.driver.provision(world.spec);
    const avd = join(avdDirectory, provisioned.deviceId, "simlock.avd");
    // why: a saved device is typed by its own AVD's config, which the fake `avdmanager` writes only as far as RAM.
    await world.filesystem.writeFileAtomic(
      join(avd, "config.ini"),
      "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\nhw.ramSize=2048\n",
    );
    const ready = await world.driver.makeReady(provisioned);
    const settingsOnDisk = join(avd, "settings_global.xml");
    await world.filesystem.writeFileAtomic(settingsOnDisk, "adb_enabled=1");
    const putAt = world.clock.now();
    const inner = world.host.runner();
    const guest: ProcessRunner = {
      ...inner,
      run: async (command, args, options) => {
        const writtenByNow = world.clock.now() - putAt >= GUEST_WRITE_DELAY_MS;
        if (args.join(" ").endsWith("shell sync") && writtenByNow) {
          await world.filesystem.writeFileAtomic(
            settingsOnDisk,
            "adb_enabled=1 simlock_baseline=1",
          );
        }
        return inner.run(command, args, options);
      },
    };
    const driver = await createDriver(world.filesystem, guest, {
      clock: world.clock,
      database: world.database,
      ids: ["saved"],
      processTable: world.table,
    });

    const saving = driver.saveSource({ ...ready, physical: false as const });
    await advanceUntil(world.clock, saving, { stepMs: 500, withinMs: 60_000 });

    await expect(saving).resolves.toMatchObject({ sourceId: "baseline_saved" });
    expect(
      await world.filesystem.readFile(
        join(avdDirectory, "sources", "baseline_saved", "simlock.avd", "settings_global.xml"),
      ),
    ).toBe("adb_enabled=1 simlock_baseline=1");
  });
});
