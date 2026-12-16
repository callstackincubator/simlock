import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { ANDROID_SDK, requireAndroidSdk, runSdkTool } from "./helpers/test-android-sdk.js";
import { withDaemon, waitFor, type RecordedEvent, type TestEnv } from "./helpers/index.js";
import { iosDeviceSet, setDevices, sweepStaleDeviceSets } from "./helpers/ios-device-set.js";

const execFileAsync = promisify(execFile);

/**
 * why: the warm pool on real devices: a target boots a real simulator and a real emulator ahead of any
 * lease, and with the pool off a released device of each platform is deleted. The fast lane
 * proves what the pool decides against fake drivers; only a real `simctl` and a real emulator can
 * prove that the create-and-boot path works end to end, that a released simulator and emulator are deleted, and that with the pool off the next lease creates and boots a new device of each platform.
 *
 * Run only through `scripts/slow-e2e.sh e2e/slow-warm-pool.test.ts`, never in CI.
 */

/** why: an emulator listens on its console port, the adb port above it and, a fixed 3000 above the console port, its gRPC port (`GRPC_PORT_OFFSET` in the driver). */
const GRPC_PORT_OFFSET = 3000;

/** why: The ABI an emulator runs natively on this host; an image of the other ABI is listed but cannot boot. */
const HOST_ABI = process.arch === "arm64" ? "arm64-v8a" : "x86_64";

type Platform = "ios" | "android";

interface Target {
  readonly count: 1;
  readonly model: string;
  readonly osVersion: string;
  readonly platform: Platform;
}

interface Row {
  readonly id: string;
  readonly driverDeviceId: string;
  readonly state: string;
  readonly spec: { readonly platform: Platform; readonly model: string };
}

interface Grant {
  readonly device: Row;
  readonly lease: { readonly id: string };
}

interface CatalogPlatform {
  readonly platform: string;
  readonly models: readonly string[];
  readonly runtimes: readonly string[];
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
  readonly classDefaults: Readonly<Record<string, string>>;
  readonly images?: readonly { runtime: string; tag: string; abi: string }[];
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/**
 * why: the warm round's waits alone (an 8 min readiness wait, the 45 s hold and its minute of
 * slack, two 6 min leases, two 2 min releases, two 5 min waits for deleted, an 8 min wait for
 * ready again) add up to 43.75 min, plus at most 5 one-minute queries and a 5 min nuke: 53.75 min,
 * so each of those waits names itself before this fires. The setup (`warmDaemon`: the stale
 * device-set sweep and the daemon start and stop calls) has no bound of its own; this timeout
 * ends it.
 */
const WARM_ROUND_TIMEOUT = 55 * MINUTE;
const LEASE_TIMEOUT = 6 * MINUTE;
const RELEASE_TIMEOUT = 2 * MINUTE;
/** why: the driver gives an emulator 3 min to exit before it kills it, and only then deletes it. */
const DELETED_TIMEOUT = 5 * MINUTE;
/** why: Every call that asks the machine or the daemon a question (`simctl`, `adb`, the CLI), so one that never answers names itself. */
const QUERY_TIMEOUT = MINUTE;
/**
 * why: the step budgets of the pool-off test sum to 61.75 min, and so do the no-target test's.
 * Outside any step a test makes at most nine one-minute queries, and on a failure `diagnose` asks
 * for the devices (1 min) and `nuke` runs for up to 5 min: 61.75 + 9 + 1 + 5 = 76.75 min, under
 * this, so each step budget fires, naming its step, before the test's own timeout, which names
 * nothing.
 */
const COLD_TEST_TIMEOUT = 80 * MINUTE;
const DAEMON_START_BUDGET = 5 * MINUTE;
const READY_TIMEOUT = 8 * MINUTE;
/** why: How long a shut-down device is watched: longer than one pool tick (30s, WARM_POOL_TICK_MS), so a pool still on would have booted it. */
const HOLD = 45 * SECOND;

async function installedIosRuntimes(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "runtimes", "-j"], {
      timeout: QUERY_TIMEOUT,
    });
    const parsed = JSON.parse(stdout) as {
      runtimes: { version: string; isAvailable: boolean; platform?: string }[];
    };
    return parsed.runtimes
      .filter((runtime) => runtime.isAvailable && (runtime.platform ?? "iOS") === "iOS")
      .map((runtime) => runtime.version);
  } catch (error: unknown) {
    // why: A timed-out simctl is a hang to report, not "no iOS runtime installed".
    if ((error as { killed?: boolean }).killed === true) throw error;
    return [];
  }
}

/** why: the daemon boots only an image of the host's ABI (`system-images/<api>/<tag>/<abi>`) from the SDK it finds, so the image is looked for under that SDK's root. */
function installedAndroidImages(): boolean {
  if (ANDROID_SDK === undefined) return false;
  const root = join(ANDROID_SDK.root, "system-images");
  if (!existsSync(root)) return false;
  try {
    const dirs = (path: string) =>
      readdirSync(path).filter(
        // why: the driver follows links, so a folder counts by its target; a plain file or a dangling link does not.
        (name) => statSync(join(path, name), { throwIfNoEntry: false })?.isDirectory() === true,
      );
    return dirs(root).some((api) =>
      dirs(join(root, api)).some((tag) => existsSync(join(root, api, tag, HOST_ABI))),
    );
  } catch {
    return false;
  }
}

async function missingPlatform(): Promise<string | undefined> {
  if (process.platform !== "darwin" || (await installedIosRuntimes()).length === 0) {
    return "iOS is missing: no macOS host with an installed iOS runtime";
  }
  if (!installedAndroidImages()) {
    return `Android is missing: no complete SDK with an installed ${HOST_ABI} system image`;
  }
  return undefined;
}

/** why: Simlock's emulators live on Simlock's own adb server, so that is the one to ask; `any` lists an emulator in whatever state adb shows it. */
async function onlineEmulators(adbServerPort: number, any = false): Promise<string[]> {
  const { stdout } = await runSdkTool(
    requireAndroidSdk().adb,
    ["-P", String(adbServerPort), "devices"],
    {
      timeout: QUERY_TIMEOUT,
    },
  ).catch((error: unknown) => {
    // why: A timed-out adb is a hang to report, not "no emulator online".
    if ((error as { killed?: boolean }).killed === true) throw error;
    return { stdout: "" };
  });
  return stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => (any ? line.startsWith("emulator-") : line.endsWith("device")))
    .map((line) => line.split(/\s+/)[0] as string);
}

/**
 * why: ADR 0119: with the pool off an early settle may keep an emulator online after a release. Its copy boots under `<root>/sources/` (both paths through `realpath`, as the driver's ownership check does, because the test home is under macOS's `/var` link); an emulator that is gone by the time it is asked is not counted either. Any other emulator is the lease's.
 */
async function emulatorsOutsideSettles(env: TestEnv, adbServerPort: number): Promise<string[]> {
  const sources = await realpath(join(env.home, "devices", "android", "sources")).catch(() =>
    join(env.home, "devices", "android", "sources"),
  );
  const outside: string[] = [];
  for (const serial of await onlineEmulators(adbServerPort)) {
    const answer = await runSdkTool(
      requireAndroidSdk().adb,
      ["-P", String(adbServerPort), "-s", serial, "emu", "avd", "path"],
      { timeout: QUERY_TIMEOUT },
    ).catch(() => undefined);
    if (answer === undefined) continue;
    const path = await realpath(answer.stdout.split("\n")[0]?.trim() ?? "").catch(() => "");
    if (!path.startsWith(`${sources}${sep}`)) outside.push(serial);
  }
  return outside;
}

function newest(versions: readonly string[]): string | undefined {
  return [...versions].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
}

function targetFor(catalog: CatalogPlatform, platform: Platform): Target {
  const runnable =
    platform === "android"
      ? (catalog.images ?? []).filter((image) => image.abi === HOST_ABI).map((i) => i.runtime)
      : catalog.runtimes;
  const phone = catalog.classDefaults["phone"];
  const osVersion = newest(
    runnable.filter(
      (runtime) => phone !== undefined && catalog.modelRuntimes[phone]?.includes(runtime),
    ),
  );
  if (phone === undefined || osVersion === undefined) {
    throw new Error(
      `no installed ${platform} runtime pairs with the phone-class model: ${JSON.stringify(catalog)}`,
    );
  }
  return { count: 1, model: phone, osVersion, platform };
}

async function writeWarmPool(env: TestEnv, warmPool: Record<string, unknown>): Promise<void> {
  const current = JSON.parse(await readFile(env.configPath, "utf8")) as {
    warmPool?: Record<string, unknown>;
  };
  current.warmPool = { ...current.warmPool, ...warmPool };
  await writeFile(env.configPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  await env.restartDaemon();
}

interface Lane {
  readonly env: TestEnv;
  readonly adbServerPort: number;
  readonly deviceSet: string;
  readonly targets: Record<Platform, Target>;
}

/** why: a real-driver daemon with the default config, the pool off, and what it reports of each platform's catalog. */
async function realDaemon(keepSeeds: boolean) {
  await sweepStaleDeviceSets();
  const env = await withDaemon({ driver: "real", keepSeeds });
  const adbServerPort = env.adbServerPort;
  if (adbServerPort === undefined) throw new Error("the real-SDK lane must allocate an adb port");
  const reported = await env.cli(["catalog", "--json"], { timeout: QUERY_TIMEOUT });
  expect(reported.code, `catalog failed: ${reported.stderr}`).toBe(0);
  const platforms = (reported.json as { platforms: CatalogPlatform[] }).platforms;
  const catalogOf = (platform: Platform): CatalogPlatform => {
    const found = platforms.find((entry) => entry.platform === platform);
    if (found === undefined) throw new Error(`simlock catalog reported no ${platform} platform`);
    return found;
  };
  return { adbServerPort, catalogOf, env };
}

/**
 * why: a real-driver daemon whose pool targets one device of the newest runtime of each platform; with
 * `enabled: false` the config is rewritten and the daemon restarted with the pool off, so no
 * device exists until a lease asks. With `noTargets` the pool has none to fill: only the kinds it
 * learns from leases.
 */
async function warmDaemon(
  options: {
    readonly enabled?: boolean;
    readonly keepSeeds?: boolean;
    readonly noTargets?: boolean;
  } = {},
): Promise<Lane> {
  const { adbServerPort, catalogOf, env } = await realDaemon(options.keepSeeds === true);
  const targets = {
    android: targetFor(catalogOf("android"), "android"),
    ios: targetFor(catalogOf("ios"), "ios"),
  };
  await writeWarmPool(env, {
    enabled: options.enabled ?? true,
    maxConcurrentBoots: 2,
    targets: options.noTargets === true ? [] : [targets.ios, targets.android],
  });
  return { adbServerPort, deviceSet: iosDeviceSet(env.home), env, targets };
}

function recordedEvents(env: TestEnv): Promise<RecordedEvent[]> {
  return env.events(undefined, QUERY_TIMEOUT);
}

function logDeviceReady(ready: readonly RecordedEvent[]): void {
  for (const entry of ready) {
    console.info(
      `device.ready ${JSON.stringify(entry.payload)} at ${new Date(entry.timestamp).toISOString()}`,
    );
  }
}

async function devices(env: TestEnv): Promise<Row[]> {
  const listed = await env.cli(["list", "--devices"], { timeout: QUERY_TIMEOUT });
  expect(listed.code, listed.stderr).toBe(0);
  return listed.json as Row[];
}

async function untilState(
  env: TestEnv,
  driverDeviceId: string,
  state: string,
  timeout = READY_TIMEOUT,
): Promise<void> {
  let last: Row[] = [];
  await waitFor(
    async () => {
      last = await devices(env);
      return last.some((row) => row.driverDeviceId === driverDeviceId && row.state === state);
    },
    {
      interval: 1000,
      label: () =>
        `${driverDeviceId} is ${state}; last saw ${JSON.stringify(last.map((r) => [r.driverDeviceId, r.state]))}`,
      timeout,
    },
  );
}

/**
 * why: Runs `check` (which throws on a violation) at every poll for `duration`, and fails on the first
 * poll that throws: waitFor swallows a throwing predicate and keeps polling, so the violation is
 * kept here, the predicate returns true so the loop stops at once, and the violation is rethrown
 * straight after, without waiting out the window.
 */
async function holds(label: string, duration: number, check: () => Promise<void>): Promise<void> {
  const until = Date.now() + duration;
  let violation: unknown;
  await waitFor(
    async () => {
      try {
        await check();
      } catch (error: unknown) {
        violation = error;
        return true;
      }
      return Date.now() >= until;
    },
    { interval: 2000, label, timeout: duration + MINUTE },
  );
  if (violation !== undefined) throw violation;
}

/** why: an end state must hold, not be seen once, so one poll that finds a device out of `state` fails. */
async function holdState(
  env: TestEnv,
  driverDeviceIds: readonly string[],
  state: string,
  duration: number,
): Promise<void> {
  await holds(`${driverDeviceIds.join(" and ")} stay ${state}`, duration, async () => {
    const rows = await devices(env);
    for (const driverDeviceId of driverDeviceIds) {
      const row = rows.find((entry) => entry.driverDeviceId === driverDeviceId);
      expect(row?.state, `${driverDeviceId} stays ${state}`).toBe(state);
    }
  });
}

async function untilReadyReplacement(
  env: TestEnv,
  platform: Platform,
  except: string,
): Promise<Row> {
  let found: Row | undefined;
  await waitFor(
    async () => {
      found = (await devices(env)).find(
        (row) => row.spec.platform === platform && row.state === "ready" && row.id !== except,
      );
      return found !== undefined;
    },
    {
      interval: 1000,
      label: () => `a ready ${platform} device in place of ${except}`,
      timeout: READY_TIMEOUT,
    },
  );
  if (found === undefined) throw new Error(`no ready ${platform} replacement`);
  return found;
}

async function untilEachPlatformHasReady(env: TestEnv): Promise<void> {
  let last: Row[] = [];
  await waitFor(
    async () => {
      last = await devices(env);
      return (["ios", "android"] as const).every((platform) =>
        last.some((row) => row.spec.platform === platform && row.state === "ready"),
      );
    },
    {
      interval: 1000,
      label: () => `a ready device on each platform; last saw ${JSON.stringify(last)}`,
      timeout: READY_TIMEOUT,
    },
  );
}

function expectOneReadyPerPlatform(rows: readonly Row[]): void {
  for (const platform of ["ios", "android"] as const) {
    expect(
      rows.filter((row) => row.spec.platform === platform).map((row) => row.state),
      `${platform} devices`,
    ).toEqual(["ready"]);
  }
}

async function untilBothReady(env: TestEnv): Promise<Row[]> {
  let last: Row[] = [];
  await waitFor(
    async () => {
      last = await devices(env);
      return (["ios", "android"] as const).every((platform) =>
        last.some((row) => row.spec.platform === platform && row.state === "ready"),
      );
    },
    {
      interval: 2000,
      label: () => `a ready simulator and a ready emulator; last saw ${JSON.stringify(last)}`,
      timeout: READY_TIMEOUT,
    },
  );
  return last;
}

async function lease(
  env: TestEnv,
  target: Target,
  agent: string,
): Promise<{ readonly grant: Grant; readonly stderr: string }> {
  const result = await env.cli(
    [
      "lease",
      "--platform",
      target.platform,
      "--device",
      target.model,
      "--os",
      target.osVersion,
      "--agent-id",
      agent,
      "--detach",
    ],
    { timeout: LEASE_TIMEOUT },
  );
  expect(result.code, `${target.platform} lease failed: ${result.stderr}`).toBe(0);
  return { grant: result.json as Grant, stderr: result.stderr };
}

async function release(env: TestEnv, grant: Grant): Promise<void> {
  const released = await env.cli(["release", grant.lease.id], { timeout: RELEASE_TIMEOUT });
  expect(released.code, `release failed: ${released.stderr}`).toBe(0);
}

function bootingLines(stderr: string): string[] {
  return stderr.split("\n").filter((line) => {
    try {
      const parsed = JSON.parse(line) as { push?: string; stage?: string };
      return parsed.push === "progress" && parsed.stage === "booting";
    } catch {
      return false;
    }
  });
}

async function expectGrantedWarm(
  env: TestEnv,
  granted: readonly Grant[],
  readyEvents: readonly { timestamp: number }[],
): Promise<void> {
  const grantedEvents = (await recordedEvents(env)).filter(
    (entry) => entry.event === "lease.granted",
  );
  for (const grant of granted) {
    const entry = grantedEvents.find(
      (candidate) => (candidate.payload as { leaseId?: string }).leaseId === grant.lease.id,
    );
    expect(
      entry?.payload,
      `${grant.device.spec.platform}: lease.granted names the warm pool as its source`,
    ).toMatchObject({ source: "warm" });
    expect(entry?.timestamp ?? 0).toBeGreaterThan(
      Math.max(...readyEvents.map((ready) => ready.timestamp)),
    );
  }
}

/**
 * why: Runs one named step of a long test with its own budget. It logs when the step starts and ends,
 * so the slow-lane log shows where a run is, and it fails with the step's name when the budget
 * runs out: a hang names itself long before the test's own timeout, which names nothing.
 */
async function step<T>(name: string, budget: number, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  console.info(`step start: ${name} (budget ${Math.round(budget / SECOND)}s)`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`step "${name}" did not finish within ${budget}ms`)),
          budget,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    console.info(`step end: ${name} after ${Math.round((Date.now() - started) / SECOND)}s`);
  }
}

/** why: On a failure, what the daemon last said and what it held: the log is all that is left of a torn-down home. */
async function diagnose(env: TestEnv): Promise<void> {
  try {
    const log = await readFile(env.logPath, "utf8");
    console.info(`daemon.log tail:\n${log.split("\n").slice(-60).join("\n")}`);
  } catch (error: unknown) {
    console.info(`daemon.log unreadable: ${String(error)}`);
  }
  try {
    console.info(`devices at failure: ${JSON.stringify(await devices(env))}`);
  } catch (error: unknown) {
    console.info(`devices at failure unreadable: ${String(error)}`);
  }
}

async function expectBootedFresh(
  env: TestEnv,
  platform: Platform,
  second: { readonly grant: Grant; readonly stderr: string },
  released: Grant,
): Promise<void> {
  expect(bootingLines(second.stderr), `${platform}: the lease waited on a boot`).not.toEqual([]);
  const granted = (await recordedEvents(env)).find(
    (entry) =>
      entry.event === "lease.granted" &&
      (entry.payload as { leaseId?: string }).leaseId === second.grant.lease.id,
  );
  expect(granted, `${platform}: a lease.granted event names the second lease`).toBeDefined();
  expect(
    granted?.payload,
    `${platform}: the grant did not come from a warm device`,
  ).not.toMatchObject({ source: "warm" });
  expect(
    second.grant.device.id,
    `${platform}: the second lease boots a new device, not the one the first released`,
  ).not.toBe(released.device.id);
}

function expectOnlyReleasedDevices(
  rows: readonly Row[],
  first: Readonly<Record<Platform, { readonly grant: Grant }>>,
): void {
  for (const platform of ["ios", "android"] as const) {
    expect(
      rows.filter((row) => row.spec.platform === platform).map((row) => [row.id, row.state]),
      `${platform}: the released device is the only record and it is deleted`,
    ).toEqual([[first[platform].grant.device.id, "deleted"]]);
  }
}

async function expectSecondBootsRunning(
  env: TestEnv,
  deviceSet: string,
  adbServerPort: number,
  second: Readonly<Record<Platform, { readonly grant: Grant }>>,
): Promise<void> {
  const rows = await devices(env);
  for (const { grant } of [second.ios, second.android]) {
    expect(
      rows.find((row) => row.id === grant.device.id)?.state,
      `${grant.device.spec.platform} device is leased after its second boot`,
    ).toBe("leased");
  }
  expect(
    (await setDevices(deviceSet, { timeoutMs: QUERY_TIMEOUT })).find(
      (device) => device.udid === second.ios.grant.device.driverDeviceId,
    )?.state,
  ).toBe("Booted");
  expect(
    (await emulatorsOutsideSettles(env, adbServerPort)).length,
    "the emulator booted again and is online",
  ).toBeGreaterThan(0);
}

/** why: a plain TCP connect, the same test the allocator's probe makes: a listener answers it, a free port refuses. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function nuke(env: TestEnv): Promise<void> {
  await env.cli(["nuke", "--yes"], { timeout: 5 * MINUTE }).catch(() => undefined);
}

describe(
  "warm pool targets (real simctl and emulator)",
  { tags: ["slow", "ios", "android"] },
  () => {
    it(
      "with a target of one iPhone and one Android phone, one simulator and one emulator are ready before any lease and stay the only devices for a pool tick; the first lease of each targeted model is granted warm with no booting progress, and after release each device is deleted, never reclaimed, and each platform still has a ready device",
      { timeout: WARM_ROUND_TIMEOUT },
      async (context) => {
        const missing = await missingPlatform();
        if (missing !== undefined) context.skip(missing);
        const { env, targets } = await warmDaemon({ keepSeeds: true });
        try {
          const rows = await untilBothReady(env);

          expectOneReadyPerPlatform(rows);
          await holds("one ready device per platform", HOLD, async () => {
            expectOneReadyPerPlatform(await devices(env));
          });
          const before = await recordedEvents(env);
          expect(
            before.filter((entry) => entry.event.startsWith("lease.")),
            "no lease was asked for before the devices were ready",
          ).toEqual([]);
          const readyEvents = before.filter((entry) => entry.event === "device.ready");
          logDeviceReady(readyEvents);
          expect(
            readyEvents.map((entry) => (entry.payload as { deviceId: string }).deviceId).sort(),
          ).toEqual(rows.map((row) => row.id).sort());

          const granted: Grant[] = [];
          for (const platform of ["ios", "android"] as const) {
            const { grant, stderr } = await lease(env, targets[platform], `warm-${platform}`);
            expect(
              bootingLines(stderr),
              `${platform}: the first lease must not wait on a boot`,
            ).toEqual([]);
            granted.push(grant);
          }

          await expectGrantedWarm(env, granted, readyEvents);

          for (const grant of granted) await release(env, grant);
          // why: a released device is deleted, never wiped and kept; the pool booted a second device of each kind while the first was leased (a target counts ready devices only), so each kind already has its ready device.
          for (const grant of granted) {
            await untilState(env, grant.device.driverDeviceId, "deleted", DELETED_TIMEOUT);
          }
          await untilEachPlatformHasReady(env);
          const afterRelease = await recordedEvents(env);
          expect(
            afterRelease.filter((entry) => entry.event === "device.reclaimed"),
            "a virtual device is never reclaimed",
          ).toEqual([]);
          for (const grant of granted) {
            expect(
              afterRelease
                .filter(
                  (entry) =>
                    entry.event === "device.deleted" &&
                    (entry.payload as { deviceId?: string }).deviceId === grant.device.id,
                )
                .map((entry) => (entry.payload as { initiator?: string }).initiator),
              `${grant.device.spec.platform}: device.deleted initiator of the released device`,
            ).toEqual(["lease-end"]);
          }
        } finally {
          await nuke(env);
        }
      },
    );

    it(
      "with warmPool.enabled false, a released simulator and a released emulator are both deleted, and the next lease creates and boots a new one of each",
      { timeout: COLD_TEST_TIMEOUT },
      async (context) => {
        const missing = await missingPlatform();
        if (missing !== undefined) context.skip(missing);
        // why: the daemon is restarted with the targets and enabled false in one config write, so the
        // pool never has a target to boot: the only device of each kind is the one the first lease
        // creates, and once released it is deleted, so the next lease has to create another.
        let lane: Lane | undefined;
        try {
          // why: Inside the try and a step, so a hung setup names itself. `lane` is unset then, so
          // `diagnose` and `nuke` are skipped; they run once `warmDaemon` has returned.
          lane = await step("start the daemon with the pool off", DAEMON_START_BUDGET, () =>
            warmDaemon({ enabled: false }),
          );
          const { adbServerPort, deviceSet, env, targets } = lane;
          const first = {
            android: await step(
              "first lease: create and boot the emulator",
              LEASE_TIMEOUT + MINUTE,
              () => lease(env, targets.android, "cold-android"),
            ),
            ios: await step(
              "first lease: create and boot the simulator",
              LEASE_TIMEOUT + MINUTE,
              () => lease(env, targets.ios, "cold-ios"),
            ),
          };
          await step("release the simulator", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, first.ios.grant),
          );
          await step("release the emulator", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, first.android.grant),
          );

          const iosUdid = first.ios.grant.device.driverDeviceId;
          const androidId = first.android.grant.device.driverDeviceId;
          await step("the simulator is deleted", DELETED_TIMEOUT + MINUTE, () =>
            untilState(env, iosUdid, "deleted", DELETED_TIMEOUT),
          );
          await step("the emulator is deleted", DELETED_TIMEOUT + MINUTE, () =>
            untilState(env, androidId, "deleted", DELETED_TIMEOUT),
          );
          await step("simctl no longer lists the simulator", 2 * MINUTE, () =>
            waitFor(
              async () =>
                !(await setDevices(deviceSet, { timeoutMs: QUERY_TIMEOUT })).some(
                  (device) => device.udid === iosUdid,
                ),
              { interval: 1000, label: "the simulator is gone from simctl", timeout: MINUTE },
            ),
          );
          await step("no emulator is online", 2 * MINUTE, () =>
            waitFor(async () => (await emulatorsOutsideSettles(env, adbServerPort)).length === 0, {
              interval: 1000,
              label: "no emulator is online on Simlock's adb server",
              timeout: MINUTE,
            }),
          );

          // why: deleted is an end state: the pool, if it were on, would make a device of each kind again within this window.
          await step("the simulator and the emulator stay deleted", HOLD + 2 * MINUTE, () =>
            holdState(env, [iosUdid, androidId], "deleted", HOLD),
          );
          expect(
            (await setDevices(deviceSet, { timeoutMs: QUERY_TIMEOUT })).some(
              (device) => device.udid === iosUdid,
            ),
            "the simulator is still gone from simctl",
          ).toBe(false);
          expect(
            await emulatorsOutsideSettles(env, adbServerPort),
            "no emulator came back online",
          ).toEqual([]);

          // why: the next lease creates and boots a new device: it waits on a boot, is granted, and its device really is running.
          // Each platform has exactly one record, the released device, deleted.
          expectOnlyReleasedDevices(await devices(env), first);
          const second = {
            android: await step("second lease: boot the emulator", LEASE_TIMEOUT, () =>
              lease(env, targets.android, "again-android"),
            ),
            ios: await step("second lease: boot the simulator", LEASE_TIMEOUT, () =>
              lease(env, targets.ios, "again-ios"),
            ),
          };
          for (const platform of ["ios", "android"] as const) {
            await expectBootedFresh(env, platform, second[platform], first[platform].grant);
          }
          await expectSecondBootsRunning(env, deviceSet, adbServerPort, second);

          await step("release the second simulator lease", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, second.ios.grant),
          );
          await step("release the second emulator lease", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, second.android.grant),
          );
        } catch (error: unknown) {
          if (lane !== undefined) await diagnose(lane.env);
          throw error;
        } finally {
          if (lane !== undefined) await nuke(lane.env);
        }
      },
    );

    it(
      "with no target, a released simulator and a released emulator are deleted and a new one of each is ready, shut down with the pool off, and booted again from the record with it on",
      { timeout: COLD_TEST_TIMEOUT },
      async (context) => {
        const missing = await missingPlatform();
        if (missing !== undefined) context.skip(missing);
        let lane: Lane | undefined;
        try {
          lane = await step("start the daemon with no target", DAEMON_START_BUDGET, () =>
            warmDaemon({ keepSeeds: true, noTargets: true }),
          );
          const { env, targets } = lane;
          const first = {
            android: await step("lease the emulator", LEASE_TIMEOUT + MINUTE, () =>
              lease(env, targets.android, "learn-android"),
            ),
            ios: await step("lease the simulator", LEASE_TIMEOUT + MINUTE, () =>
              lease(env, targets.ios, "learn-ios"),
            ),
          };
          await step("release the simulator", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, first.ios.grant),
          );
          await step("release the emulator", RELEASE_TIMEOUT + MINUTE, () =>
            release(env, first.android.grant),
          );
          await step("both released devices are deleted", DELETED_TIMEOUT + MINUTE, async () => {
            await untilState(
              env,
              first.ios.grant.device.driverDeviceId,
              "deleted",
              DELETED_TIMEOUT,
            );
            await untilState(
              env,
              first.android.grant.device.driverDeviceId,
              "deleted",
              DELETED_TIMEOUT,
            );
          });
          // why: the pool learned each kind from its lease and makes a new device of it.
          const replaced = await step(
            "a new device of each kind is ready",
            READY_TIMEOUT,
            async () => ({
              android: await untilReadyReplacement(env, "android", first.android.grant.device.id),
              ios: await untilReadyReplacement(env, "ios", first.ios.grant.device.id),
            }),
          );
          const iosUdid = replaced.ios.driverDeviceId;
          const androidId = replaced.android.driverDeviceId;
          await step("both stay ready", HOLD + 2 * MINUTE, () =>
            holdState(env, [iosUdid, androidId], "ready", HOLD),
          );

          await step("the pool off shuts both down", 12 * MINUTE, async () => {
            await writeWarmPool(env, { enabled: false });
            await untilState(env, iosUdid, "shutdown", 5 * MINUTE);
            await untilState(env, androidId, "shutdown", 5 * MINUTE);
          });
          await step(
            "the pool on boots both from the record, before any lease",
            READY_TIMEOUT,
            async () => {
              await writeWarmPool(env, { enabled: true });
              await untilState(env, iosUdid, "ready");
              await untilState(env, androidId, "ready");
            },
          );
        } catch (error: unknown) {
          if (lane !== undefined) await diagnose(lane.env);
          throw error;
        } finally {
          if (lane !== undefined) await nuke(lane.env);
        }
      },
    );

    it(
      "a daemon stop while the warm pool's Android seed is booting ends with the emulator gone and no folder or adb server left, and a start after it readies the target's device",
      { timeout: 25 * MINUTE },
      async (context) => {
        if (!installedAndroidImages()) {
          context.skip(`Android is missing: no ${HOST_ABI} system image`);
        }
        let env: TestEnv | undefined;
        try {
          const started = await step("start a daemon with one Android target", 5 * MINUTE, () =>
            realDaemon(false),
          );
          env = started.env;
          const target = targetFor(started.catalogOf("android"), "android");
          await step("write the target; the pool starts making the seed", 3 * MINUTE, () =>
            writeWarmPool(started.env, { enabled: true, maxConcurrentBoots: 1, targets: [target] }),
          );
          const sources = join(started.env.home, "devices", "android", "sources");
          // why: the emulator's log is written as the seed's emulator is started, so it marks a make that is past its folder and into its first boot.
          await step("the seed's emulator is booting", 5 * MINUTE, () =>
            waitFor(
              () =>
                existsSync(sources) &&
                readdirSync(sources).some((seed) =>
                  existsSync(join(sources, seed, "simlock.avd", "emulator.log")),
                ),
              { interval: 500, label: "the seed's emulator log", timeout: 5 * MINUTE },
            ),
          );

          // why: the console port is the one this daemon's emulator got, so the check names it and never a port another emulator on the host may hold.
          const emulatorPorts = await step("the emulator's ports", 2 * MINUTE, async () => {
            let serials: string[] = [];
            await waitFor(
              async () => {
                serials = await onlineEmulators(started.adbServerPort, true);
                return serials.length > 0;
              },
              { interval: 500, label: "the seed's emulator in adb", timeout: 2 * MINUTE },
            );
            return serials.flatMap((serial) => {
              const port = Number(serial.replace("emulator-", ""));
              return [port, port + 1, port + GRPC_PORT_OFFSET];
            });
          });

          const stopped = await step("daemon stop", 2 * MINUTE, () =>
            started.env.cli(["daemon", "stop"], { timeout: 2 * MINUTE }),
          );

          expect(stopped.code, `daemon stop failed: ${stopped.stderr}`).toBe(0);
          expect(readdirSync(sources), "sources/ holds no folder").toEqual([]);
          for (const port of [...emulatorPorts, started.adbServerPort]) {
            expect(await listening(port), `nothing listens on ${port}`).toBe(false);
          }

          await step("start again", 3 * MINUTE, () => started.env.startDaemon());
          await step("the target's device is ready", READY_TIMEOUT, () =>
            untilReadyReplacement(started.env, "android", ""),
          );
        } catch (error: unknown) {
          if (env !== undefined) await diagnose(env);
          throw error;
        } finally {
          if (env !== undefined) await nuke(env);
        }
      },
    );
  },
);
