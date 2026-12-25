import { rm } from "node:fs/promises";

import { expect, it, onTestFinished } from "vitest";

import { NodeSqliteOpener } from "../../../ports/storage/index.js";
import { DAY, HOUR, MIN, T0, directories, execOn, rig } from "./test-usage.js";

it("an hourly prune with no old usage rows does not read the minute rows it keeps", async () => {
  onTestFinished(async () => {
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
  });
  const rigged = await rig({ metricsRetention: 1_000 * DAY });
  await execOn(
    rigged.path,
    ...["w1", "w2"].flatMap((worker) =>
      ["all", "ios"].map(
        (platform) =>
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 249999)
           INSERT INTO minute_rows (workerId, platform, minute, knownMs) SELECT '${worker}', '${platform}', ${T0} - i * ${MIN}, 0 FROM n`,
      ),
    ),
  );
  const timed = (run: () => void): number => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  // why: the first prune also writes the seeded pages back from the -wal.
  rigged.clock.advance(HOUR);
  const pruneMs = Math.min(
    timed(() => rigged.clock.advance(HOUR)),
    timed(() => rigged.clock.advance(HOUR)),
    timed(() => rigged.clock.advance(HOUR)),
  );
  await rigged.history.stop();

  const reader = await new NodeSqliteOpener().open(rigged.path, { readOnly: true });
  const readAllMs = timed(() => reader.prepare("SELECT max(knownMs) FROM minute_rows").get());
  reader.close();

  expect(pruneMs).toBeLessThan(readAllMs / 4);
});
