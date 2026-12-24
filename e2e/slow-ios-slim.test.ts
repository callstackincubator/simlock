import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, type TestContext } from "vitest";

import { waitFor, withDaemon } from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";
import { REPO_ROOT } from "./helpers/repo-root.js";
import {
  iosDeviceSet,
  processesInDeviceSet,
  runtimeRootProcesses,
  setDevices,
  simctlInSet,
  sweepStaleDeviceSets,
} from "./helpers/ios-device-set.js";

interface LeaseGrant {
  readonly lease: string;
  readonly udid: string;
  readonly mode: "slim" | "full";
  /** why: the categories the grant says the lease kept running; absent for a lease with no `--except`. */
  readonly except?: readonly string[];
  /** why: the features the grant says the lease needed running; absent for a lease with no `--needs`. */
  readonly needs?: readonly string[];
  readonly deviceSet: string;
}

interface CatalogPlatform {
  readonly platform: string;
  readonly models: readonly string[];
  readonly runtimes: readonly string[];
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
}

const execFileAsync = promisify(execFile);

interface SimslimGroup {
  readonly id: string;
  readonly labels: readonly string[];
}

/** why: the shipped program is asked itself, so the test holds no copy of its lists either. */
async function simslim<Answer>(...args: string[]): Promise<Answer> {
  const program = `simslim-darwin-${process.arch === "arm64" ? "arm64" : "amd64"}`;
  const { stdout } = await execFileAsync(
    join(REPO_ROOT, "dist", "vendor", "simslim", program),
    args,
  );
  return JSON.parse(stdout) as Answer;
}

const slimCategories = () => simslim<readonly SimslimGroup[]>("profiles", "--json");
const slimFeatures = () => simslim<readonly SimslimGroup[]>("doctor", "--list", "--json");

/** why: a category left on wins over a slimmed one that shares a service. */
function servicesOff(
  categories: readonly SimslimGroup[],
  { except = [], keep = [] }: { except?: readonly string[]; keep?: readonly string[] } = {},
): readonly string[] {
  const on = new Set([...keep, ...servicesOf(categories, except)]);
  return [...new Set(categories.flatMap((category) => category.labels))].filter(
    (label) => !on.has(label),
  );
}

function servicesOf(groups: readonly SimslimGroup[], ids: readonly string[]): readonly string[] {
  return groups.filter((group) => ids.includes(group.id)).flatMap((group) => group.labels);
}

/** why: which of `labels` are not in the state a test names, so a failure prints them. */
async function wrongServices(
  grant: LeaseGrant,
  expected: { readonly off?: readonly string[]; readonly on?: readonly string[] },
): Promise<{ readonly stillOn: string[]; readonly wronglyOff: string[] }> {
  const disabled = await printDisabled(grant);
  return {
    stillOn: (expected.off ?? []).filter((label) => !disabled.has(label)),
    wronglyOff: (expected.on ?? []).filter((label) => disabled.has(label)),
  };
}

const NONE_WRONG = { stillOn: [], wronglyOff: [] };

/** why: every command the daemon ran on this simulator, from its debug log: a slim one is written once, booted once and checked once, and simslim is told not to boot. */
async function slimmingCommands(env: TestEnv, udid: string): Promise<string[]> {
  const log = await readFile(env.logPath, "utf8");
  return log
    .split("\n")
    .filter((line) => line.includes(udid))
    .flatMap((line) => {
      const { fields } = JSON.parse(line) as { fields?: { args?: string[]; code?: number } };
      return fields?.code === 0 ? slimmingStep(fields.args ?? []) : [];
    });
}

function slimmingStep(args: readonly string[]): readonly string[] {
  if (args.includes("on")) return [args.includes("--no-boot") ? "on --no-boot" : "on"];
  if (args.includes("verify")) return ["verify"];
  return args.includes("boot") ? ["boot"] : [];
}

const SLIMMED_IN_ONE_BOOT = ["on --no-boot", "boot", "verify"];

/** why: neither simctl nor simslim removes this folder, and one left per lease would fill the disk. */
async function settingsFolderExists(udid: string): Promise<boolean> {
  return access(`/private/var/tmp/com.apple.CoreSimulator.SimDevice.${udid}`).then(
    () => true,
    () => false,
  );
}

async function deleteAll(env: TestEnv, ...grants: readonly LeaseGrant[]): Promise<void> {
  const nuked = await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
  expect(nuked.code, `nuke failed: ${nuked.stderr}`).toBe(0);
  for (const { udid } of grants) {
    expect(await settingsFolderExists(udid), `the settings folder of ${udid} is left`).toBe(false);
  }
}

const usedDeviceSets: string[] = [];

async function withRealDaemon(configOverrides: Record<string, unknown> = {}): Promise<TestEnv> {
  const env = await withDaemon({
    driver: "real",
    configOverrides: { log: { level: "debug" }, ...configOverrides },
    keepSeeds: true,
  });
  usedDeviceSets.push(iosDeviceSet(env.home));
  return env;
}

async function printDisabled(grant: LeaseGrant): Promise<Set<string>> {
  const { stdout } = await simctlInSet(grant.deviceSet, [
    "spawn",
    grant.udid,
    "launchctl",
    "print-disabled",
    "system",
  ]);
  const disabled = new Set<string>();
  const pattern = /"([^"]+)"\s*=>\s*disabled/g;
  for (const match of stdout.matchAll(pattern)) {
    const label = match[1];
    if (label !== undefined) disabled.add(label);
  }
  return disabled;
}

/**
 * why: Count of launchd jobs the simulator's own launchd is managing, via `launchctl list` run
 * *inside* the simulator through `simctl spawn` (not `ps` on the host, which would count host
 * processes across every booted simulator indiscriminately). One line per job plus a header
 * line; good enough as a relative, before/after comparison -- this test never asserts an
 * absolute count, only that a slim device's count is materially lower than a full device's.
 */
async function processCount(grant: LeaseGrant): Promise<number> {
  const { stdout } = await simctlInSet(grant.deviceSet, ["spawn", grant.udid, "launchctl", "list"]);
  return stdout.split("\n").filter((line) => line.trim() !== "").length;
}

function compareVersionsDescending(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

async function catalogModelAndOs(env: TestEnv): Promise<{ model: string; os: string }> {
  const catalog = await env.cli(["catalog", "--json", "--platform", "ios"]);
  expect(catalog.code, `catalog failed: ${catalog.stderr}`).toBe(0);
  const platforms = (catalog.json as { platforms: CatalogPlatform[] }).platforms;
  const iosCatalog = platforms.find((platform) => platform.platform === "ios");
  expect(iosCatalog, "simlock catalog reported no iOS platform").toBeDefined();
  // why: A listed model and a listed runtime need not pair, so take a pair the catalog lists.
  const model = iosCatalog?.models.find(
    (name) => (iosCatalog.modelRuntimes[name]?.length ?? 0) > 0,
  );
  expect(model, "simlock catalog paired no iOS model with an installed runtime").toBeDefined();
  // why: the newest runtime is the one a current Mac has, and the one with no shell in it.
  const os = [...(iosCatalog?.modelRuntimes[model as string] ?? [])].sort(
    compareVersionsDescending,
  )[0];
  return { model: model as string, os: os as string };
}

/** why: a runtime is picked by version, not by being the newest installed (ADR 0066): the first model the catalog pairs with a runtime `pick` accepts. */
async function catalogModelWithOs(
  env: TestEnv,
  context: TestContext,
  runtime: string,
  pick: (versions: readonly string[]) => string | undefined,
): Promise<{ model: string; os: string }> {
  const catalog = await env.cli(["catalog", "--json", "--platform", "ios"]);
  expect(catalog.code, `catalog failed: ${catalog.stderr}`).toBe(0);
  const iosCatalog = (catalog.json as { platforms: CatalogPlatform[] }).platforms.find(
    (platform) => platform.platform === "ios",
  );
  for (const model of iosCatalog?.models ?? []) {
    const os = pick([...(iosCatalog?.modelRuntimes[model] ?? [])].sort(compareVersionsDescending));
    if (os !== undefined) return { model, os };
  }
  // why: the lane installs no runtime, so a worker without this one skips the case, as the other slow files do.
  return context.skip(`simlock catalog pairs no iOS model with ${runtime}`);
}

async function leaseDetached(
  env: TestEnv,
  model: string,
  os: string,
  agentId: string,
  extraArgs: readonly string[] = [],
): Promise<LeaseGrant> {
  const lease = await env.cli(
    [
      "lease",
      "--platform",
      "ios",
      "--device",
      model,
      "--os",
      os,
      "--agent-id",
      agentId,
      "--detach",
      ...extraArgs,
    ],
    { timeout: 600_000 },
  );
  expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
  const grant = lease.json as {
    device: {
      driverDeviceId: string;
      except?: readonly string[];
      mode: "slim" | "full";
      needs?: readonly string[];
    };
    environment: Record<string, string>;
    lease: { id: string };
  };
  const deviceSet = grant.environment.SIMLOCK_IOS_DEVICE_SET;
  expect(deviceSet, "an iOS grant must name the device set its device lives in").toBeDefined();
  return {
    deviceSet: deviceSet as string,
    ...(grant.device.except === undefined ? {} : { except: grant.device.except }),
    lease: grant.lease.id,
    mode: grant.device.mode,
    ...(grant.device.needs === undefined ? {} : { needs: grant.device.needs }),
    udid: grant.device.driverDeviceId,
  };
}

async function slimSkips(env: TestEnv): Promise<string> {
  const log = await readFile(env.logPath, "utf8").catch(() => "");
  const skips = log.split("\n").filter((line) => line.includes("Skipped iOS device slim"));
  return skips.length === 0 ? "the daemon logged no skipped slim" : skips.join("\n");
}

async function expectSlim(env: TestEnv, mode: LeaseGrant["mode"], message: string): Promise<void> {
  expect(mode, `${message}\n${mode === "slim" ? "" : await slimSkips(env)}`).toBe("slim");
}

// why: This lane needs the real simctl toolchain and real launchd behaviour inside the simulator,
// hence darwin-only. Never installs a runtime itself (no --allow-download).
describe.skipIf(process.platform !== "darwin")(
  "iOS slim mode (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "on a default-slim worker, a cold lease naming no mode boots slim with every slim service off after one boot, and runs at least 30% fewer launchd jobs than a --mode full device beside it; a slim simulator leased after its release is a new one, slim after one boot, and the released one leaves no settings folder",
      { timeout: 900_000 },
      async () => {
        await sweepStaleDeviceSets();
        const env = await withRealDaemon({ ios: { defaultMode: "slim" } });
        const { model, os } = await catalogModelAndOs(env);

        const slimStart = Date.now();
        const slimGrant = await leaseDetached(env, model, os, "slim-cold");
        const slimDurationMs = Date.now() - slimStart;
        await expectSlim(env, slimGrant.mode, "a lease naming no mode must be slim");

        const categories = await slimCategories();
        const off = servicesOff(categories);
        // why: only a real simulator shows that launchd took every service from the one boot.
        expect(await wrongServices(slimGrant, { off })).toEqual(NONE_WRONG);
        expect(await slimmingCommands(env, slimGrant.udid)).toEqual(SLIMMED_IN_ONE_BOOT);
        const booted = await setDevices(slimGrant.deviceSet);
        expect(booted.find((device) => device.udid === slimGrant.udid)?.state).toBe("Booted");

        const recorded = await env.expectEvents(["device.slimmed"], { since: "1h" });
        const slimmedEvents = recorded.filter((event) => event.event === "device.slimmed");
        expect(slimmedEvents.length).toBe(1);
        expect(slimmedEvents[0]?.payload).toEqual({
          address: slimGrant.udid,
          categories: categories.map((category) => category.id),
          deviceId: expect.any(String),
          durationMs: expect.any(Number),
          platform: "ios",
          simslimVersion: expect.stringMatching(/^0\.18\.0-simlock\.\d+$/),
        });

        // why: The slim device stays leased, so the full one is a second device by construction.
        const fullStart = Date.now();
        const fullGrant = await leaseDetached(env, model, os, "full-beside", ["--mode", "full"]);
        const fullDurationMs = Date.now() - fullStart;
        expect(fullGrant.mode, "a --mode full lease's grant must carry mode: full").toBe("full");
        expect(await wrongServices(fullGrant, { on: off }), "a full device has all on").toEqual(
          NONE_WRONG,
        );

        const slimProcessCount = await processCount(slimGrant);
        const fullProcessCount = await processCount(fullGrant);
        const reduction = 1 - slimProcessCount / fullProcessCount;
        console.log(
          `[slim e2e] lease duration: full=${String(fullDurationMs)}ms slim(cold)=${String(slimDurationMs)}ms; ` +
            `process count: full=${String(fullProcessCount)} slim=${String(slimProcessCount)} ` +
            `(${(reduction * 100).toFixed(1)}% reduction)`,
        );
        expect(
          reduction,
          `expected the slim device's launchctl job count (${String(slimProcessCount)}) to be ` +
            `at least 30% lower than the full device's (${String(fullProcessCount)}), got a ` +
            `${(reduction * 100).toFixed(1)}% reduction`,
        ).toBeGreaterThanOrEqual(0.3);

        await env.cli(["release", slimGrant.lease]);
        // why: the release deletes the simulator, and a lease landing while it is still going provisions a second device.
        await waitFor(
          async () => {
            const rows = (await env.cli(["list", "--devices"])).json as {
              driverDeviceId: string;
              state: string;
            }[];
            return rows.some(
              (row) => row.driverDeviceId === slimGrant.udid && row.state === "deleted",
            );
          },
          { timeout: 60_000, label: "device is deleted after release" },
        );
        expect(await settingsFolderExists(slimGrant.udid), "the released one's folder").toBe(false);

        const second = await leaseDetached(env, model, os, "slim-second");

        expect(second.udid, "a released simulator is never leased again").not.toBe(slimGrant.udid);
        await expectSlim(
          env,
          second.mode,
          "the slim simulator leased after a release must be slim",
        );
        expect(await wrongServices(second, { off })).toEqual(NONE_WRONG);
        expect(await slimmingCommands(env, second.udid)).toEqual(SLIMMED_IN_ONE_BOOT);
        await deleteAll(env, second, fullGrant);
      },
    );

    it(
      "a health-monitor recovery boot of a slim device does not re-slim it",
      { timeout: 600_000 },
      async () => {
        const env = await withRealDaemon({
          ios: { defaultMode: "slim" },
          health: { probeIntervalMs: 2_000, recoveryBackoffMs: 1_000, stableObservations: 1 },
        });
        const { model, os } = await catalogModelAndOs(env);
        const grant = await leaseDetached(env, model, os, "slim-recovery", []);
        await expectSlim(env, grant.mode, "a default-slim lease must be slim");
        const off = servicesOff(await slimCategories());
        expect(await wrongServices(grant, { off })).toEqual(NONE_WRONG);

        const eventsBefore = await env.events("1h");
        const slimmedBefore = eventsBefore.filter(
          (event) => event.event === "device.slimmed",
        ).length;

        await simctlInSet(grant.deviceSet, ["shutdown", grant.udid]);

        await env.expectEvents(["device.crash-detected", "device.recovered"], {
          since: "1h",
          timeout: 180_000,
        });

        const booted = await setDevices(grant.deviceSet);
        expect(booted.find((device) => device.udid === grant.udid)?.state).toBe("Booted");

        expect(
          await wrongServices(grant, { off }),
          "expected the device to still be fully slim after recovery",
        ).toEqual(NONE_WRONG);
        expect(
          (await slimmingCommands(env, grant.udid)).filter((command) => command !== "boot"),
          "simslim runs for the prepare boot only",
        ).toEqual(["on --no-boot", "verify"]);

        const eventsAfter = await env.events("1h");
        const slimmedAfter = eventsAfter.filter((event) => event.event === "device.slimmed").length;
        expect(
          slimmedAfter,
          "recovery must not fire a new device.slimmed (recover purpose never slims)",
        ).toBe(slimmedBefore);

        await deleteAll(env, grant);
      },
    );

    it.for<[string, (versions: readonly string[]) => string | undefined]>([
      ["iOS 18.5", (versions: readonly string[]) => versions.find((v) => v === "18.5")],
      [
        "the newest iOS 26.x",
        (versions: readonly string[]) => versions.find((v) => v.startsWith("26.")),
      ],
    ])(
      "a lease of --mode slim --except store on %s boots once with every store service on and the rest of slim off",
      { timeout: 900_000 },
      async ([label, pick], context) => {
        const env = await withRealDaemon();
        const { model, os } = await catalogModelWithOs(env, context, label, pick);
        const except = ["store"];

        const grant = await leaseDetached(env, model, os, "slim-except", [
          "--mode",
          "slim",
          "--except",
          except.join(","),
        ]);

        await expectSlim(env, grant.mode, "a --mode slim lease with --except must be slim");
        expect(grant.except).toEqual(except);
        const categories = await slimCategories();
        expect(
          await wrongServices(grant, {
            off: servicesOff(categories, { except }),
            on: servicesOf(categories, except),
          }),
        ).toEqual(NONE_WRONG);
        expect(await slimmingCommands(env, grant.udid)).toEqual(SLIMMED_IN_ONE_BOOT);
        await deleteAll(env, grant);
      },
    );

    it(
      "a lease of --mode slim --needs widgets on the newest iOS 26.x boots once with linkd, chronod and the other widget services on and the rest of slim off",
      { timeout: 900_000 },
      async (context) => {
        const env = await withRealDaemon();
        const { model, os } = await catalogModelWithOs(env, context, "the newest iOS 26.x", (v) =>
          v.find((version) => version.startsWith("26.")),
        );

        const grant = await leaseDetached(env, model, os, "slim-needs", [
          "--mode",
          "slim",
          "--needs",
          "widgets",
        ]);

        await expectSlim(env, grant.mode, "a --mode slim lease with --needs must be slim");
        expect(grant.needs).toEqual(["widgets"]);
        const needed = servicesOf(await slimFeatures(), ["widgets"]);
        expect(needed).toEqual(expect.arrayContaining(["com.apple.linkd", "com.apple.chronod"]));
        expect(
          await wrongServices(grant, {
            off: servicesOff(await slimCategories(), { keep: needed }),
            on: needed,
          }),
        ).toEqual(NONE_WRONG);
        expect(await slimmingCommands(env, grant.udid)).toEqual(SLIMMED_IN_ONE_BOOT);
        await deleteAll(env, grant);
      },
    );

    it(
      "on the newest iOS 26.x, excepting each category in turn finds its services on",
      { timeout: 7_200_000 },
      async (context) => {
        const env = await withRealDaemon();
        const { model, os } = await catalogModelWithOs(
          env,
          context,
          "the newest iOS 26.x",
          (versions) => versions.find((version) => version.startsWith("26.")),
        );
        const categories = await slimCategories();
        for (const category of categories) {
          const grant = await leaseDetached(env, model, os, `slim-except-${category.id}`, [
            "--mode",
            "slim",
            "--except",
            category.id,
          ]);
          await expectSlim(
            env,
            grant.mode,
            `a --mode slim lease excepting ${category.id} must be slim`,
          );
          expect(grant.except).toEqual([category.id]);
          expect(
            await wrongServices(grant, { on: category.labels }),
            `a service of the excepted category ${category.id} is still off`,
          ).toEqual(NONE_WRONG);
          await env.cli(["release", grant.lease]);
        }
        await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
      },
    );

    it(
      "a warm slim device is rebooted with the smaller list and granted",
      { timeout: 1_200_000 },
      async (context) => {
        const env = await withRealDaemon({
          ios: { defaultMode: "slim" },
          warmPool: { enabled: true },
        });
        const { model, os } = await catalogModelWithOs(
          env,
          context,
          "the newest iOS 26.x",
          (versions) => versions.find((version) => version.startsWith("26.")),
        );
        // why: the pool learns the kind of a lease and boots a warm replacement once it is released.
        const taught = await leaseDetached(env, model, os, "slim-teach");
        await env.cli(["release", taught.lease]);
        let warmUdid: string | undefined;
        await waitFor(
          async () => {
            const rows = (await env.cli(["list", "--devices"])).json as {
              driverDeviceId: string;
              mode: string;
              state: string;
            }[];
            warmUdid = rows.find(
              (row) => row.state === "ready" && row.mode === "slim",
            )?.driverDeviceId;
            return warmUdid !== undefined;
          },
          { timeout: 600_000, label: "a warm slim device is ready" },
        );

        const grant = await leaseDetached(env, model, os, "slim-warm-except", [
          "--except",
          "store",
        ]);

        expect(grant.udid, "the warm device is the one granted").toBe(warmUdid);
        expect(grant.except).toEqual(["store"]);
        expect(
          await wrongServices(grant, { on: servicesOf(await slimCategories(), ["store"]) }),
        ).toEqual(NONE_WRONG);
        await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
      },
    );

    it(
      "a worker's exclude turns off a service no category holds, and its keep list keeps a category's service running",
      { timeout: 1_800_000 },
      async (context) => {
        const diagnosticd = "com.apple.diagnosticd";
        const apsd = "com.apple.apsd";
        // why: one lane home serves one env at a time (keepSeeds), so one daemon runs both configs in turn.
        const env = await withRealDaemon({ ios: { defaultMode: "slim" } });
        const categories = await slimCategories();
        const except = categories.map((category) => category.id);
        const { model, os } = await catalogModelWithOs(
          env,
          context,
          "iOS 26 or newer",
          (versions) => versions.find((version) => Number(version.split(".")[0]) >= 26),
        );
        await env.withConfig({ ios: { slim: { except, exclude: [diagnosticd] } } }, async () => {
          const excluded = await leaseDetached(env, model, os, "slim-exclude");
          await expectSlim(env, excluded.mode, "a worker with only an exclude must grant slim");
          expect((await printDisabled(excluded)).has(diagnosticd)).toBe(true);
          expect(
            await runtimeRootProcesses("diagnosticd", excluded),
            "no diagnosticd runs while the excluding worker's device is booted",
          ).toEqual([]);
          expect(await slimmingCommands(env, excluded.udid)).toEqual(SLIMMED_IN_ONE_BOOT);
          await deleteAll(env, excluded);
        });

        await env.withConfig({ ios: { slim: { keep: [apsd] } } }, async () => {
          const kept = await leaseDetached(env, model, os, "slim-keep");
          await expectSlim(env, kept.mode, "a worker with only a keep list must grant slim");
          expect(
            await wrongServices(kept, {
              off: servicesOff(categories, { keep: [apsd] }),
              on: [apsd],
            }),
          ).toEqual(NONE_WRONG);
          await deleteAll(env, kept);
        });
      },
    );

    it(
      "no simulator from this file's device sets is still running after its flows",
      { timeout: 60_000 },
      async () => {
        expect(usedDeviceSets.length, "expected the flows above to have run").toBeGreaterThan(0);
        for (const deviceSet of usedDeviceSets) {
          expect(
            await processesInDeviceSet(deviceSet),
            `a simulator of ${deviceSet} outlived its test`,
          ).toEqual([]);
        }
      },
    );
  },
);
