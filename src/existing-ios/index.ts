import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import { inTransaction, type SqliteOpener } from "../ports/storage/index.js";

const simulator = z.object({ udid: z.uuid(), name: z.string(), isAvailable: z.boolean() });
const listing = z.object({ devices: z.record(z.string(), z.array(simulator)) });
const entry = z.object({ udid: z.uuid(), name: z.string(), leaseId: z.uuid().nullable() });

export interface ExistingIosDependencies {
  readonly home: string;
  readonly filesystem: Filesystem;
  readonly runner: ProcessRunner;
  readonly sqlite: SqliteOpener;
}

export async function existingIosRegistry({
  home,
  filesystem,
  runner,
  sqlite,
}: ExistingIosDependencies) {
  // why: these simulators never become daemon records, because the daemon's lifecycle erases and deletes its virtual devices. The file sits under the account's home, not the daemon's, so installations with different daemon homes share one pool.
  const root = join(home, ".simlock");
  await filesystem.mkdirp(root, { mode: 0o700 });
  const db = await sqlite.open(join(root, "existing-ios.sqlite"), { readOnly: false });
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS simulator (
        udid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        leaseId TEXT UNIQUE
      );
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const all = () =>
    z.array(entry).parse(db.prepare("SELECT * FROM simulator ORDER BY name, udid").all());
  async function available() {
    const result = await runner.run("/usr/bin/xcrun", ["simctl", "list", "devices", "-j"], {
      timeoutMs: 30_000,
      maxStdoutBytes: 8 * 1024 * 1024,
    });
    if (result.code !== 0 || result.endedBy !== undefined) {
      throw new Error("Could not list Xcode's default simulator device set.");
    }
    return Object.entries(listing.parse(JSON.parse(result.stdout)).devices)
      .filter(([runtime]) => runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"))
      .flatMap(([, devices]) => devices)
      .filter((device) => device.isAvailable)
      .map((device) => ({ ...device, udid: device.udid.toUpperCase() }));
  }
  const liveNames = async () =>
    new Map((await available()).map((device) => [device.udid, device.name]));
  const folder = (udid: string) =>
    join(home, "Library", "Developer", "CoreSimulator", "Devices", udid);
  async function isMarked(udid: string) {
    for (const directory of [folder(udid), join(folder(udid), "data")]) {
      if (await filesystem.exists(join(directory, "simlock-mark.json"))) return true;
    }
    return false;
  }

  return {
    close: () => db.close(),
    async list() {
      // why: leases never expire, so the lease id a crashed caller left must stay readable when Xcode cannot list its simulators.
      const live = await liveNames().catch(() => new Map<string, string>());
      return all().map((device) => ({ ...device, name: live.get(device.udid) ?? device.name }));
    },
    async register(udid: string) {
      const found = (await available()).find((device) => device.udid === udid);
      if (found === undefined || !(await filesystem.exists(join(folder(udid), "device.plist")))) {
        throw new Error("Simulator is unavailable in Xcode's default device set.");
      }
      if (await isMarked(udid)) throw new Error("This simulator is already managed by Simlock.");
      db.prepare(`
        INSERT INTO simulator (udid, name) VALUES (?, ?)
        ON CONFLICT (udid) DO UPDATE SET name = excluded.name
      `).run(udid, found.name);
      return entry.parse(db.prepare("SELECT * FROM simulator WHERE udid = ?").get(udid));
    },
    async lease(prefix: string) {
      const live = await liveNames();
      // why: the daemon can create a simulator in this device set and mark it only after it was registered here; a lease on one would not stop the daemon erasing it.
      for (const { udid } of all()) if (await isMarked(udid)) live.delete(udid);
      return inTransaction(db, () => {
        const device = all().find(
          (candidate) => candidate.leaseId === null && live.get(candidate.udid)?.startsWith(prefix),
        );
        if (device === undefined) throw new Error("No matching registered simulator is free.");
        const leaseId = randomUUID();
        db.prepare("UPDATE simulator SET leaseId = ? WHERE udid = ?").run(leaseId, device.udid);
        return { ...device, name: live.get(device.udid) ?? device.name, leaseId };
      });
    },
    release(leaseId: string) {
      const { changes } = db
        .prepare("UPDATE simulator SET leaseId = NULL WHERE leaseId = ?")
        .run(leaseId);
      if (Number(changes) === 0) throw new Error("Unknown existing simulator lease.");
    },
    unregister(udid: string) {
      const { changes } = db
        .prepare("DELETE FROM simulator WHERE udid = ? AND leaseId IS NULL")
        .run(udid);
      if (Number(changes) === 0) throw new Error("Simulator is not registered or is still leased.");
    },
  };
}
