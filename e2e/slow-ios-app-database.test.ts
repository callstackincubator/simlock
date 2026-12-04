import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { createGunzip } from "node:zlib";
import { describe, expect, it } from "vitest";

import { IOS } from "./helpers/agent-device-targets.js";
import { waitFor, withDaemon } from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";
import { sweepStaleDeviceSets } from "./helpers/ios-device-set.js";
import { DEVICE_READY_MS } from "./helpers/wait.js";

interface Grant {
  readonly deviceSet: string | undefined;
  readonly leaseId: string;
  readonly udid: string;
}

const XCODE_OWN_SET = join(homedir(), "Library", "Developer", "CoreSimulator", "Devices");
const DATABASE_FILE = /^com\.apple\.LaunchServices-.*\.csstore$/;
const NOT_KEPT = /app database of source \S+ is not kept \((.*?)\); its copies rebuild it at boot/;
const REBUILT = /the simulator rebuilt the app database of/;
const UDID_FORM = /[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/gi;

async function lease(env: TestEnv, extra: readonly string[] = []): Promise<Grant> {
  const granted = await env.cli(
    ["lease", "--platform", "ios", "--agent-id", "app-database", "--detach", ...extra],
    { timeout: DEVICE_READY_MS },
  );
  expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
  const grant = granted.json as {
    device: { driverDeviceId: string };
    environment: Record<string, string>;
    lease: { id: string };
  };
  return {
    deviceSet: grant.environment.SIMLOCK_IOS_DEVICE_SET,
    leaseId: grant.lease.id,
    udid: grant.device.driverDeviceId,
  };
}

async function release(env: TestEnv, grant: Grant): Promise<void> {
  const released = await env.cli(["release", grant.leaseId]);
  expect(released.code, `release failed: ${released.stderr}`).toBe(0);
}

/** why: ADR 0104: in every path `simctl listapps` prints under the device set's folder, the folder right after it is the lease's own UDID; a system app's bundle sits in the runtime's folder, outside the set, and is not matched. */
async function expectOwnAppPaths(env: TestEnv, grant: Grant): Promise<void> {
  const folder = grant.deviceSet ?? XCODE_OWN_SET;
  const listed = await env.cli(["simctl", "listapps", grant.udid]);
  expect(listed.code, `listapps failed: ${listed.stderr}`).toBe(0);
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = [...listed.stdout.matchAll(new RegExp(`${escaped}/([^/"\\s]+)`, "g"))].map(
    (match) => (match[1] ?? "").toUpperCase(),
  );
  expect(named.length, "listapps prints no path under the device set").toBeGreaterThan(0);
  expect(
    named.filter((udid) => udid !== grant.udid.toUpperCase()),
    "a path names a simulator that is not the lease's",
  ).toEqual([]);
}

/** why: ADR 0104 §3: the daemon logs, at debug level, how each copy was made; a lease made by the fast copy has its line and the daemon has no line that the fast copy failed. The time is printed for the pull request. */
async function expectFastCopy(env: TestEnv, grant: Grant): Promise<void> {
  const log = await daemonLog(env);
  const line = new RegExp(`copied ${grant.udid} in (\\d+) ms by fast copy`, "i").exec(log);
  expect(line?.[0], `the log has no fast copy line for ${grant.udid}`).toBeDefined();
  expect(/fast copy failed \(/.exec(log)?.[0], "the log says the fast copy failed").toBeUndefined();
  console.log(`[ios-app-database] ${line?.[0] ?? ""}`);
}

/** why: the lease's simulator takes an app install after a fast copy, as the baseline's does. */
async function expectInstallWorks(env: TestEnv, grant: Grant): Promise<void> {
  const installed = await env.cli(["simctl", "install", grant.udid, IOS.app]);
  expect(installed.code, `install failed: ${installed.stderr}`).toBe(0);
}

async function daemonLog(env: TestEnv): Promise<string> {
  return readFile(env.logPath, "utf8");
}

/** why: the "simulator rebuilt the app database" line is the product's logged fallback when the simulator replaces a kept database at boot (about one cold boot in three on 2026-12-03, cause unknown), so the test prints it and never fails on it; the "is not kept" line is a real failure here. */
async function expectNoNotKeptLine(env: TestEnv): Promise<void> {
  const log = await daemonLog(env);
  expect(NOT_KEPT.exec(log)?.[0], "the log says a database is not kept").toBeUndefined();
  const rebuilt = REBUILT.exec(log)?.[0];
  if (rebuilt !== undefined) console.log(`[ios-app-database] allowed: ${rebuilt}`);
}

/** why: the "simulator rebuilt" line logs once per runtime in a daemon run, so only a daemon's first lease shows whether its boot kept the database; each of up to three attempts has a fresh daemon, and the first whose lease logged no such line is the kept side. */
async function keptSide(): Promise<{ env: TestEnv; keptStrings: Set<string> }> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // why: a warm pool would grant a spare cloned before `breakChecksum`, so the "rebuilt" lease could be a second kept simulator.
    const env = await withDaemon({
      configOverrides: { warmPool: { enabled: false } },
      driver: "real",
    });
    const kept = await lease(env);
    const keptStrings = await lsdiagnoseStrings(kept.deviceSet ?? "", kept.udid);
    await release(env, kept);
    const log = await daemonLog(env);
    expect(NOT_KEPT.exec(log)?.[0], "the log says a database is not kept").toBeUndefined();
    if (!REBUILT.test(log)) return { env, keptStrings };
    console.log(`[ios-app-database] attempt ${attempt}: the kept side rebuilt`);
    // why: one worker runs per user, so the next attempt's daemon starts only after this one is gone; `daemon stop` answers when the stop starts, so wait for its socket to go.
    await env.cli(["daemon", "stop"]);
    await waitFor(() => !existsSync(env.socketPath), {
      label: "the rebuilt attempt's daemon stopped",
      timeout: 60_000,
    });
  }
  throw new Error(
    "none of three leases kept its app database, so there is no kept side to compare",
  );
}

/** why: the ready seed's app database, the file a copy keeps or loses. */
async function seedDatabasePath(env: TestEnv): Promise<string> {
  const database = new DatabaseSync(join(env.home, "state.db"), { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout=5000");
    const row = database
      .prepare(
        "SELECT set_path, udid FROM ios_source_data WHERE kind = 'seed' AND state = 'ready' ORDER BY created_at DESC",
      )
      .get() as { set_path: string; udid: string } | undefined;
    if (row === undefined) throw new Error("no ready seed in state.db");
    const folder = join(row.set_path, row.udid, "data", "var", "db", "lsd");
    const name = (await readdir(folder)).find((entry) => DATABASE_FILE.test(entry));
    if (name === undefined) throw new Error(`the ready seed holds no app database in ${folder}`);
    return join(folder, name);
  } finally {
    database.close();
  }
}

/** why: the stored checksum at offset 6 is changed, so the rule no longer fits the file (ADR 0104 §2: an unknown format); the answer puts it back. */
async function breakChecksum(path: string): Promise<() => Promise<void>> {
  const original = await readFile(path);
  const broken = Buffer.from(original);
  broken[6] = (original[6] ?? 0) ^ 0xff;
  expect(broken.readUInt16LE(6), "the changed checksum is still a valid one").toBeGreaterThan(2);
  await writeFile(path, broken);
  return async () => {
    await writeFile(path, original);
  };
}

function maskedString(text: string): string {
  return text
    .replace(UDID_FORM, "<udid>")
    .replace(/x-csstore-vis-unit:[^\s<]*/g, "x-csstore-vis-unit:<address>")
    .replace(/^_CSbr\d+$/, "_CSbr<index>");
}

/** why: ADR 0104: `lsdiagnose` prints a gzip stream; one string is the content of one `<string>` element, with each UDID, every record address and every `_CSbr<n>` array index masked. */
async function lsdiagnoseStrings(deviceSet: string, udid: string): Promise<Set<string>> {
  const scratch = await mkdtemp(join(tmpdir(), "ios-app-database-"));
  try {
    const dump = join(scratch, "lsdiagnose.gz");
    const handle = await open(dump, "w");
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("xcrun", ["simctl", "--set", deviceSet, "spawn", udid, "lsdiagnose"], {
          stdio: ["ignore", handle.fd, "inherit"],
        });
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`lsdiagnose exited ${String(code)}`)),
        );
      });
    } finally {
      await handle.close();
    }
    const strings = new Set<string>();
    const lines = createInterface({
      crlfDelay: Infinity,
      input: createReadStream(dump).pipe(createGunzip()),
    });
    for await (const line of lines) {
      for (const match of line.matchAll(/<string>([^<]*)<\/string>/g)) {
        strings.add(maskedString(match[1] ?? ""));
      }
    }
    return strings;
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

async function installedVersions(): Promise<string[]> {
  const output = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const child = spawn("xcrun", ["simctl", "list", "runtimes", "-j"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("exit", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
  const parsed = JSON.parse(output) as {
    runtimes: { version: string; isAvailable: boolean; platform?: string }[];
  };
  return parsed.runtimes
    .filter((runtime) => runtime.isAvailable && (runtime.platform ?? "iOS") === "iOS")
    .map((runtime) => runtime.version)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// why: this lane needs the real simctl toolchain on Xcode 27, hence darwin-only; it never installs a runtime.
describe.skipIf(process.platform !== "darwin")(
  "iOS app database kept at the copy's UDID (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "a lease's simulator keeps an app database that names only its own UDID, and the daemon log has no line about a database that is not kept",
      { timeout: 1_200_000 },
      async () => {
        await sweepStaleDeviceSets();
        const env = await withDaemon({
          configOverrides: { log: { level: "debug" } },
          driver: "real",
        });

        const grant = await lease(env);
        await expectOwnAppPaths(env, grant);
        await expectFastCopy(env, grant);
        await expectInstallWorks(env, grant);
        await release(env, grant);
        const second = await lease(env);
        await expectOwnAppPaths(env, second);
        await release(env, second);

        await expectNoNotKeptLine(env);
      },
    );

    it(
      "a worker in Xcode's own device set keeps the app database too",
      { timeout: 1_200_000 },
      async () => {
        const env = await withDaemon({
          configOverrides: {
            log: { level: "debug" },
            drivers: { ios: { deviceSet: "default" } },
            warmPool: { enabled: false },
          },
          driver: "real",
        });

        const first = await lease(env);
        await release(env, first);
        const grant = await lease(env);
        await expectOwnAppPaths(env, grant);
        await expectFastCopy(env, grant);
        await release(env, grant);

        await expectNoNotKeptLine(env);
      },
    );

    it(
      "an older installed iOS runtime keeps the app database too",
      { timeout: 1_200_000 },
      async (context) => {
        const versions = await installedVersions();
        const older = versions.at(-2);
        if (older === undefined || versions.length < 2) context.skip();
        await sweepStaleDeviceSets();
        const env = await withDaemon({ driver: "real" });

        const first = await lease(env, ["--os", older ?? ""]);
        await release(env, first);
        const grant = await lease(env, ["--os", older ?? ""]);
        await expectOwnAppPaths(env, grant);
        await release(env, grant);

        await expectNoNotKeptLine(env);
      },
    );

    it(
      "a seed whose stored checksum was changed gives copies that rebuild the database, the log says so, and the kept and the rebuilt simulator hold the same strings",
      { timeout: 1_800_000 },
      async () => {
        await sweepStaleDeviceSets();
        const { env, keptStrings } = await keptSide();
        await breakChecksum(await seedDatabasePath(env));
        const rebuilt = await lease(env);
        const rebuiltStrings = await lsdiagnoseStrings(rebuilt.deviceSet ?? "", rebuilt.udid);
        await release(env, rebuilt);

        expect(NOT_KEPT.exec(await daemonLog(env))?.[1]).toBe("unknown format");
        expect(
          [...keptStrings].filter((text) => !rebuiltStrings.has(text)),
          "strings only the kept simulator holds",
        ).toEqual([]);
        expect(
          [...rebuiltStrings].filter((text) => !keptStrings.has(text)),
          "strings only the rebuilt simulator holds",
        ).toEqual([]);
      },
    );

    it.each(["full", "slim"])(
      "three leases with the database kept are granted sooner together than three with it deleted, in turn, for --mode %s",
      { timeout: 3_600_000 },
      async (mode) => {
        await sweepStaleDeviceSets();
        // why: a warm pool boots the next copy before it is asked for, so a lease would be granted from a copy made under the other side's database; with the pool off every lease boots its own copy.
        const env = await withDaemon({
          configOverrides: { warmPool: { enabled: false } },
          driver: "real",
        });
        const first = await lease(env, ["--mode", mode]);
        await release(env, first);
        const database = await seedDatabasePath(env);
        const timed = async (): Promise<number> => {
          const started = Date.now();
          const grant = await lease(env, ["--mode", mode]);
          const elapsed = Date.now() - started;
          await release(env, grant);
          return elapsed;
        };

        const keptMs: number[] = [];
        const deletedMs: number[] = [];
        for (let round = 0; round < 3; round += 1) {
          keptMs.push(await timed());
          const restore = await breakChecksum(database);
          deletedMs.push(await timed());
          await restore();
        }

        const seconds = (values: readonly number[]): string =>
          values.map((value) => (value / 1_000).toFixed(1)).join(", ");
        console.log(
          `[ios-app-database] --mode ${mode}: kept ${seconds(keptMs)} s; deleted ${seconds(deletedMs)} s`,
        );
        const total = (values: readonly number[]): number =>
          values.reduce((sum, value) => sum + value, 0);
        // why: the two sides ran in turn on one host, so the load is shared; the claim is which side took longer together, which no clock bound can state.
        const saved = total(deletedMs) - total(keptMs);
        expect(saved, `kept ${seconds(keptMs)} s, deleted ${seconds(deletedMs)} s`).toBeGreaterThan(
          0,
        );
      },
    );
  },
);
