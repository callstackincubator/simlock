import { rm } from "node:fs/promises";

import { expect, it, onTestFinished } from "vitest";

import { directories, rig, sizeOf, stopping } from "./test-history.js";
import { HOUR } from "./testing.js";

it("the hourly prune does not hold the event loop for a reader in another connection, which would be the 5 s busy timeout", async () => {
  onTestFinished(async () => {
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
  });
  const rigged = await rig();
  const history = rigged.history();
  await history.start();
  stopping(rigged.bus, "a");
  const reader = await rigged.sqlite.open(rigged.dbPath, { readOnly: true });
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM events").get();
  stopping(rigged.bus, "b");

  const started = performance.now();
  rigged.clock.advance(HOUR);
  const heldMs = performance.now() - started;
  const walWhileRead = await sizeOf(`${rigged.dbPath}-wal`);
  reader.exec("COMMIT");
  reader.close();
  rigged.clock.advance(HOUR);
  const walAfter = await sizeOf(`${rigged.dbPath}-wal`);
  await history.stop();

  expect(heldMs).toBeLessThan(2_500);
  expect(walWhileRead).toBeGreaterThan(0);
  expect(walAfter).toBe(0);
});
