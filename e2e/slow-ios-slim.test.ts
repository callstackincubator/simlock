import { readFile } from "node:fs/promises";
import { describe, expect, it, type TestContext } from "vitest";

import { SLIM_CATEGORIES, SLIM_FEATURES, labelsFor } from "../src/drivers/ios/index.js";
import { waitFor, withDaemon } from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";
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

const usedDeviceSets: string[] = [];

async function withRealDaemon(configOverrides: Record<string, unknown> = {}): Promise<TestEnv> {
  const env = await withDaemon({ driver: "real", configOverrides, keepSeeds: true });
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

const ALL_LABELS = new Set(labelsFor(SLIM_CATEGORIES));
const ALL_CATEGORY_NAMES = new Set(SLIM_CATEGORIES.map((category) => category.name));

// why: This lane needs the real simctl toolchain and real launchd behaviour inside the simulator,
// hence darwin-only. Never installs a runtime itself (no --allow-download).
describe.skipIf(process.platform !== "darwin")(
  "iOS slim mode (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "on a default-slim worker, a cold lease naming no mode boots slim with every label disabled, and runs at least 30% fewer launchd jobs than a --mode full device beside it; a slim simulator leased after its release is a new one, slim with every label disabled after one boot",
      { timeout: 900_000 },
      async () => {
        await sweepStaleDeviceSets();
        const env = await withRealDaemon({ ios: { defaultMode: "slim" } });
        const { model, os } = await catalogModelAndOs(env);

        const slimStart = Date.now();
        const slimGrant = await leaseDetached(env, model, os, "slim-cold");
        const slimDurationMs = Date.now() - slimStart;
        await expectSlim(env, slimGrant.mode, "a lease naming no mode must be slim");

        // why: only a real simulator shows that launchd took every label from the one boot.
        const slimDisabled = await printDisabled(slimGrant);
        const missing = [...ALL_LABELS].filter((label) => !slimDisabled.has(label));
        expect(
          missing.length,
          `expected every slim label disabled on a slim device, missing ${missing.length} of ${ALL_LABELS.size}: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? "..." : ""}`,
        ).toBe(0);
        const booted = await setDevices(slimGrant.deviceSet);
        expect(booted.find((device) => device.udid === slimGrant.udid)?.state).toBe("Booted");

        const recorded = await env.expectEvents(["device.slimmed"], { since: "1h" });
        const slimmedEvents = recorded.filter((event) => event.event === "device.slimmed");
        expect(slimmedEvents.length).toBe(1);
        const slimmedFact = slimmedEvents[0]?.payload as {
          categories: readonly string[];
          labelCount: number;
          unknownLabels: readonly string[];
        };
        expect(new Set(slimmedFact.categories)).toEqual(ALL_CATEGORY_NAMES);
        expect(slimmedFact.labelCount).toBe(ALL_LABELS.size);
        // why: reported, not asserted empty: Apple can rename or drop a daemon between runtimes,
        // and that is evidence for the report, not a failure.
        console.log(
          `[slim e2e] unknownLabels (${slimmedFact.unknownLabels.length}): ` +
            JSON.stringify(slimmedFact.unknownLabels),
        );

        // why: The slim device stays leased, so the full one is a second device by construction.
        const fullStart = Date.now();
        const fullGrant = await leaseDetached(env, model, os, "full-beside", ["--mode", "full"]);
        const fullDurationMs = Date.now() - fullStart;
        expect(fullGrant.mode, "a --mode full lease's grant must carry mode: full").toBe("full");
        const fullDisabled = await printDisabled(fullGrant);
        const fullOverlap = [...ALL_LABELS].filter((label) => fullDisabled.has(label));
        expect(
          fullOverlap,
          `a full device must have none of the slim labels disabled, found: ${fullOverlap.join(", ")}`,
        ).toEqual([]);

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

        const second = await leaseDetached(env, model, os, "slim-second");

        expect(second.udid, "a released simulator is never leased again").not.toBe(slimGrant.udid);
        await expectSlim(
          env,
          second.mode,
          "the slim simulator leased after a release must be slim",
        );
        const disabled = await printDisabled(second);
        expect([...ALL_LABELS].filter((label) => !disabled.has(label))).toEqual([]);
        await env.cli(["nuke", "--yes"], { timeout: 180_000 });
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
        const disabledBefore = await printDisabled(grant);
        expect([...ALL_LABELS].filter((label) => !disabledBefore.has(label)).length).toBe(0);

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

        const disabledAfter = await printDisabled(grant);
        const missingAfter = [...ALL_LABELS].filter((label) => !disabledAfter.has(label));
        expect(missingAfter, "expected the device to still be fully slim after recovery").toEqual(
          [],
        );

        const eventsAfter = await env.events("1h");
        const slimmedAfter = eventsAfter.filter((event) => event.event === "device.slimmed").length;
        expect(
          slimmedAfter,
          "recovery must not fire a new device.slimmed (recover purpose never slims)",
        ).toBe(slimmedBefore);

        await env.cli(["release", grant.lease]).catch(() => undefined);
        await env.cli(["nuke", "--yes"], { timeout: 180_000 });
      },
    );

    it.for<[string, (versions: readonly string[]) => string | undefined]>([
      ["iOS 18.5", (versions: readonly string[]) => versions.find((v) => v === "18.5")],
      [
        "the newest iOS 26.x",
        (versions: readonly string[]) => versions.find((v) => v.startsWith("26.")),
      ],
    ])(
      "a lease of --mode slim --except store,other on %s finds every store and other label enabled",
      { timeout: 900_000 },
      async ([label, pick], context) => {
        const env = await withRealDaemon();
        const { model, os } = await catalogModelWithOs(env, context, label, pick);
        const except = ["store", "other"];

        const grant = await leaseDetached(env, model, os, "slim-except", [
          "--mode",
          "slim",
          "--except",
          except.join(","),
        ]);

        await expectSlim(env, grant.mode, "a --mode slim lease with --except must be slim");
        expect(grant.except).toEqual(except);
        const disabled = await printDisabled(grant);
        const kept = labelsFor(
          SLIM_CATEGORIES.filter((category) => except.includes(category.name)),
        );
        expect(
          kept.filter((label) => disabled.has(label)),
          "a label of an excepted category is still disabled",
        ).toEqual([]);
        await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
      },
    );

    it(
      "a lease of --mode slim --needs push on the newest iOS 26.x finds the push labels enabled",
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
          "push",
        ]);

        await expectSlim(env, grant.mode, "a --mode slim lease with --needs must be slim");
        expect(grant.needs).toEqual(["push"]);
        const disabled = await printDisabled(grant);
        const pushLabels = SLIM_FEATURES.filter((feature) => feature.name === "push").flatMap(
          (feature) => feature.labels,
        );
        expect(pushLabels.length, "push names at least one launchd label").toBeGreaterThan(0);
        expect(
          pushLabels.filter((label) => disabled.has(label)),
          "a label of the needed push feature is still disabled",
        ).toEqual([]);
        const others = labelsFor(SLIM_CATEGORIES).filter((label) => !pushLabels.includes(label));
        expect(others.length, "slim turns off labels besides push").toBeGreaterThan(0);
        expect(
          others.filter((label) => !disabled.has(label)),
          "a label outside the needed push feature is not disabled",
        ).toEqual([]);
        await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
      },
    );

    it(
      "on the newest iOS 26.x, excepting each category in turn finds its labels enabled",
      { timeout: 7_200_000 },
      async (context) => {
        const env = await withRealDaemon();
        const { model, os } = await catalogModelWithOs(
          env,
          context,
          "the newest iOS 26.x",
          (versions) => versions.find((version) => version.startsWith("26.")),
        );
        for (const category of SLIM_CATEGORIES) {
          const grant = await leaseDetached(env, model, os, `slim-except-${category.name}`, [
            "--mode",
            "slim",
            "--except",
            category.name,
          ]);
          await expectSlim(
            env,
            grant.mode,
            `a --mode slim lease excepting ${category.name} must be slim`,
          );
          expect(grant.except).toEqual([category.name]);
          const disabled = await printDisabled(grant);
          expect(
            labelsFor([category]).filter((label) => disabled.has(label)),
            `a label of the excepted category ${category.name} is still disabled`,
          ).toEqual([]);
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
        const disabled = await printDisabled(grant);
        expect(
          labelsFor(SLIM_CATEGORIES.filter((category) => category.name === "store")).filter(
            (label) => disabled.has(label),
          ),
        ).toEqual([]);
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
        const { model, os } = await catalogModelWithOs(
          env,
          context,
          "iOS 26 or newer",
          (versions) => versions.find((version) => Number(version.split(".")[0]) >= 26),
        );
        await env.withConfig(
          { ios: { slim: { except: [...ALL_CATEGORY_NAMES], exclude: [diagnosticd] } } },
          async () => {
            const excluded = await leaseDetached(env, model, os, "slim-exclude");
            await expectSlim(env, excluded.mode, "a worker with only an exclude must grant slim");
            expect((await printDisabled(excluded)).has(diagnosticd)).toBe(true);
            expect(
              await runtimeRootProcesses("diagnosticd", excluded),
              "no diagnosticd runs while the excluding worker's device is booted",
            ).toEqual([]);
            await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
          },
        );

        await env.withConfig({ ios: { slim: { keep: [apsd] } } }, async () => {
          const kept = await leaseDetached(env, model, os, "slim-keep");
          await expectSlim(env, kept.mode, "a worker with only a keep list must grant slim");
          const disabled = await printDisabled(kept);
          expect(disabled.has(apsd), "apsd is kept running by ios.slim.keep").toBe(false);
          expect(
            [...ALL_LABELS].filter((label) => label !== apsd && !disabled.has(label)),
            "every other category label is disabled",
          ).toEqual([]);
          await env.cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 });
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
