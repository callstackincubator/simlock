import { describe, expect, it, vi } from "vitest";

import { KeptCategoriesError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import {
  type Fault,
  RECORDED,
  SIMSLIM_VERSION,
  SLIM_CATEGORY_NAMES,
  slimServicesOf,
  startFakeSimslim,
} from "../../../../simslim/testing.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import type { SlimmedFact, SlimSkippedFact } from "../../index.js";
import { iosDriverOver, scriptedStateOf } from "../../test-driver.js";
import {
  createSlimDriver,
  deviceRoot,
  driverData,
  exceptAllBut,
  FaultyFilesystem,
  plantManagedDevice,
  slimBootCalls,
} from "../../test-slim.js";
import type { SimctlDriverConfig } from "./definition.js";
import { SimctlHost, simctlHostOptions } from "../../test-simctl-host.js";

const slim18_5 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };
const { udid } = slim18_5;
const device = { address: udid, deviceId: udid, driverData: slim18_5 };
const apsd = "com.apple.apsd";
const chronod = "com.apple.chronod";
const passd = "com.apple.passd";
const unmanaged = "com.example.unmanaged";

type Settings = Omit<SimctlDriverConfig["slim"], "bootTimeoutMs">;

interface Boot {
  readonly settings?: Settings;
  readonly except?: readonly string[];
  readonly needs?: readonly string[];
  readonly on?: Fault;
  readonly verify?: Fault;
  /** why: the services iOS brings up otherwise than simslim set them, `true` for off. */
  readonly cameUpAs?: Readonly<Record<string, boolean>>;
  readonly purpose?: "recover";
}

/** why: one simulator made ready by the real driver and the real simslim module, over a fake program and a fake simctl. */
async function boot(options: Boot) {
  const filesystem = new FaultyFilesystem();
  await plantManagedDevice(filesystem);
  const settings = options.settings ?? {};
  const clock = new FakeClock(0);
  const { program, simslim } = await startFakeSimslim({ clock, filesystem, settings });
  if (options.on !== undefined) program.faults.on = options.on;
  if (options.verify !== undefined) program.faults.verify = options.verify;
  if (options.cameUpAs !== undefined) {
    const services = options.cameUpAs;
    program.onWritten = (id) => program.setServices(id, services);
  }
  const order: string[] = [];
  const calls = slimBootCalls(udid).map((step) => ({
    ...step,
    onSpawn: () => void order.push(step.match.args[3]!),
  }));
  const runner = new ScriptedProcessRunner(options.purpose === "recover" ? calls.slice(1) : calls);
  program.stateOf = scriptedStateOf(runner);
  const spawn = program.spawn.bind(program);
  program.spawn = (command, args, spawnOptions) => {
    order.push(`simslim ${args[2] ?? ""}`);
    return spawn(command, args, spawnOptions);
  };
  const onSlimmed = vi.fn<(fact: SlimmedFact) => void>();
  const onSlimSkipped = vi.fn<(fact: SlimSkippedFact) => void>();
  const driver = await createSlimDriver(
    runner,
    filesystem,
    { bootTimeoutMs: 300_000, ...settings },
    onSlimmed,
    onSlimSkipped,
    false,
    clock,
    undefined,
    simslim,
  );
  const ready = driver
    .makeReady(device, {
      except: options.except ?? [],
      mode: "slim",
      needs: options.needs ?? [],
      purpose: options.purpose ?? "prepare",
    })
    .then(
      (result) => result.mode,
      (error: unknown) => error,
    );
  await advanceUntil(clock, ready, { stepMs: 1_000, withinMs: 200_000 });
  return {
    boots: runner.calls.filter(({ args }) => args.includes("boot")).length,
    events: onSlimmed.mock.calls.map(([fact]) => fact),
    order,
    logged: onSlimSkipped.mock.calls.map(([fact]) => fact),
    outcome: await ready,
    services: await program.services(udid),
    simslimCalls: program.simulatorCalls,
  };
}

// why: what the shipped program printed for a booted iOS 26.5 simulator.
const failed: Fault = {
  code: 1,
  stderr: "simslim: simulator must be shut down to be slimmed without a boot (it is Booted)\n",
  stdout: "",
};
const noAnswer: Fault = { code: 1, stderr: RECORDED.verifyError, stdout: "" };
const writeFailure =
  "simslim could not write its settings: exit 1: simulator must be shut down to be slimmed without a boot (it is Booted)";
const checkFailure = "simslim could not check it: exit 1: no simulator with udid NOPE";
const oneOff = (label: string) => `1 services did not come up as simslim set them; first: ${label}`;

// why: the outcome table of #2703, one case per row and per kind of lease. `worked` is an `on` that exited 0.
describe("a slim boot over simslim", () => {
  const plain = { lease: "a plain lease", asks: {} };
  const except = { lease: "a lease with --except store", asks: { except: ["store"] } };
  const needs = { lease: "a lease with --needs push", asks: { needs: ["push"] } };
  const met = {
    lease: "a lease whose need this worker does not turn off",
    asks: { needs: ["push"], settings: { except: ["web"], keep: [apsd] } },
  };
  const keptOf = { except: passd, needs: apsd };

  it.each([
    { ...plain, on: undefined, event: true },
    { ...except, on: undefined, event: true },
    { ...needs, on: undefined, event: true },
    { ...plain, on: failed, event: false },
    { ...met, on: failed, event: false },
  ])(
    "is granted slim when the simulator came up as asked, announced only when the write worked: $lease, event $event",
    async ({ asks, event, on }) => {
      const run = await boot({ ...asks, ...(on === undefined ? {} : { on }) });

      expect(run.outcome).toBe("slim");
      expect(run.events.length).toBe(event ? 1 : 0);
      expect(run.logged.map(({ detail }) => detail)).toEqual(event ? [] : [writeFailure]);
      expect(run.boots).toBe(1);
    },
  );

  it.each([except, needs])(
    "fails for $lease when the write failed, though the simulator came up as asked",
    async ({ asks }) => {
      const run = await boot({ ...asks, on: failed });

      expect(run.outcome).toEqual(new KeptCategoriesError(writeFailure));
      expect(run.events).toEqual([]);
    },
  );

  it.each([
    { ...plain, on: undefined, prefix: "" },
    { ...plain, on: failed, prefix: `${writeFailure}; ` },
    { ...except, on: undefined, prefix: "" },
    { ...except, on: failed, prefix: `${writeFailure}; ` },
    { ...needs, on: undefined, prefix: "" },
    { ...needs, on: failed, prefix: `${writeFailure}; ` },
  ])(
    "is granted full, with a log line, when a service nobody asked for came up otherwise: $lease, after '$prefix'",
    async ({ asks, on, prefix }) => {
      const run = await boot({
        ...asks,
        cameUpAs: { [chronod]: false },
        ...(on === undefined ? {} : { on }),
      });

      expect(run.outcome).toBe("full");
      expect(run.events).toEqual([]);
      expect(run.logged).toEqual([
        { deviceId: udid, detail: `${prefix}${oneOff(chronod)}`, reason: "apply-failed" },
      ]);
    },
  );

  it.each([
    { ...except, on: undefined, service: keptOf.except },
    { ...except, on: failed, service: keptOf.except },
    { ...needs, on: undefined, service: keptOf.needs },
    { ...needs, on: failed, service: keptOf.needs },
  ])(
    "fails for $lease when $service, which it asked for, is off",
    async ({ asks, on, service }) => {
      const run = await boot({
        ...asks,
        cameUpAs: { [service]: true },
        ...(on === undefined ? {} : { on }),
      });

      expect(run.outcome).toBeInstanceOf(KeptCategoriesError);
      expect(String(run.outcome)).toContain(`off although asked for: ${service}`);
      expect(run.events).toEqual([]);
    },
  );

  it.each([
    { ...plain, on: undefined, mode: "slim", detail: checkFailure },
    { ...met, on: undefined, mode: "slim", detail: checkFailure },
    { ...plain, on: failed, mode: "full", detail: `${writeFailure}; ${checkFailure}` },
    { ...met, on: failed, mode: "full", detail: `${writeFailure}; ${checkFailure}` },
  ])(
    "is granted $mode, unannounced, when simslim could not look: $lease, $detail",
    async ({ asks, detail, mode, on }) => {
      const run = await boot({ ...asks, verify: noAnswer, ...(on === undefined ? {} : { on }) });

      expect(run.outcome).toBe(mode);
      expect(run.events).toEqual([]);
      expect(run.logged.map((fact) => fact.detail)).toEqual([detail]);
    },
  );

  it.each([
    { ...except, on: undefined, verify: noAnswer, detail: checkFailure },
    { ...except, on: failed, verify: noAnswer, detail: `${writeFailure}; ${checkFailure}` },
    { ...needs, on: undefined, verify: noAnswer, detail: checkFailure },
    { ...needs, on: failed, verify: noAnswer, detail: `${writeFailure}; ${checkFailure}` },
    {
      ...needs,
      on: undefined,
      verify: "hangs" as const,
      detail: "simslim could not check it: it did not answer `verify` within 120 s",
    },
  ])(
    "fails for $lease when simslim could not look: $detail",
    async ({ asks, detail, on, verify }) => {
      const run = await boot({ ...asks, verify, ...(on === undefined ? {} : { on }) });

      expect(run.outcome).toEqual(new KeptCategoriesError(detail));
      expect(run.events).toEqual([]);
    },
  );

  it("announces the categories turned off on this simulator, and the version that did it", async () => {
    const run = await boot({ except: ["store"], settings: { except: ["web"] } });

    expect(run.events).toEqual([
      {
        address: udid,
        categories: SLIM_CATEGORY_NAMES.filter((name) => name !== "store" && name !== "web"),
        deviceId: udid,
        durationMs: 0,
        simslimVersion: SIMSLIM_VERSION,
      },
    ]);
    expect(SIMSLIM_VERSION).toMatch(/^\d+\.\d+\.\d+-simlock\.\d+$/);
  });

  it("is full when every category is left on, and slim with no category once an exclude name is off", async () => {
    const nothing = await boot({ settings: { except: exceptAllBut() } });
    expect(nothing.outcome).toBe("full");
    expect(nothing.events).toEqual([]);
    expect(nothing.logged.map(({ detail }) => detail)).toEqual([
      "ios.slim.except leaves every slim category on",
    ]);

    const byLease = await boot({
      except: ["store"],
      settings: { except: exceptAllBut("store") },
    });
    expect(byLease.outcome).toBe("full");
    expect(byLease.events).toEqual([]);
    expect(byLease.logged).toEqual([]);

    const excluded = await boot({ settings: { except: exceptAllBut(), exclude: [unmanaged] } });
    expect(excluded.outcome).toBe("slim");
    expect(excluded.services.get(unmanaged)).toBe(true);
    expect(excluded.events).toEqual([expect.objectContaining({ categories: [] })]);
  });

  it("leaves on every service of a category left on, though a slimmed category names it too", async () => {
    const shared = slimServicesOf("store").filter((label) =>
      slimServicesOf("icloud").includes(label),
    );
    expect(shared).not.toEqual([]);

    const run = await boot({ settings: { except: exceptAllBut("icloud") } });

    expect(run.outcome).toBe("slim");
    for (const label of shared) expect(run.services.get(label), label).toBe(false);
  });

  it("names the driver's device set, and runs simslim once before the boot and once after it", async () => {
    const run = await boot({ settings: { except: ["store"] } });
    const set = ["--set", deviceRoot];

    expect(run.simslimCalls).toEqual([
      [...set, "on", udid, "--no-boot", "--except", "store"],
      [...set, "verify", udid, "--json", "--except", "store"],
    ]);
    expect(run.order).toEqual([
      "rename",
      "simslim on",
      "boot",
      "bootstatus",
      "listapps",
      "simslim verify",
    ]);
  });

  it("names no device set under Xcode's own, which simslim reads unasked", async () => {
    const filesystem = new MemoryFilesystem();
    const processRunner = new SimctlHost(filesystem);
    const { program, simslim } = await startFakeSimslim({ filesystem });
    program.stateOf = (id) => processRunner.stateOf(id);
    const driver = await iosDriverOver({
      ...(await simctlHostOptions()),
      driverConfig: { deviceSet: "default" },
      filesystem,
      processRunner,
      slimming: simslim,
    });
    const made = await processRunner.run("xcrun", ["simctl", "create", "one", "type", "runtime"]);
    const id = made.stdout.trim();

    const ready = await driver.makeReady(
      { address: id, deviceId: id, driverData: { ...slim18_5, udid: id } },
      { mode: "slim", purpose: "prepare" },
    );

    expect(ready.mode).toBe("slim");
    expect(program.simulatorCalls).toEqual([
      ["on", id, "--no-boot"],
      ["verify", id, "--json"],
    ]);
  });

  it("lets the check decide when simslim could not be started to write, as after any failed write: full for a simulator nothing was turned off on", async () => {
    const run = await boot({ on: "not-executable" });

    expect(run.outcome).toBe("full");
    expect(run.boots).toBe(1);
    expect(run.events).toEqual([]);
    expect(run.logged.map(({ detail }) => detail)).toEqual([
      expect.stringMatching(
        /^simslim could not write its settings: it may not be executed; \d+ services did not come up/,
      ),
    ]);
  });

  it("runs no simslim for a recovery boot under a lease", async () => {
    const run = await boot({ needs: ["push"], purpose: "recover" });

    expect(run.outcome).toBe("full");
    expect(run.simslimCalls).toEqual([]);
    expect(run.boots).toBe(1);
  });

  it("turns a name taken out of ios.slim.exclude back on at the next boot of the same simulator, and leaves the entries iOS turned on", async () => {
    const filesystem = new FaultyFilesystem();
    await plantManagedDevice(filesystem);
    const bootWith = async (settings: Settings) => {
      const { program, simslim } = await startFakeSimslim({ filesystem, settings });
      const driver = await createSlimDriver(
        new ScriptedProcessRunner(slimBootCalls(udid)),
        filesystem,
        { bootTimeoutMs: 300_000, ...settings },
        undefined,
        undefined,
        false,
        new FakeClock(),
        undefined,
        simslim,
      );
      await driver.makeReady(device, { mode: "slim", purpose: "prepare" });
      return program;
    };

    const first = await bootWith({ exclude: [unmanaged] });
    expect((await first.services(udid)).get(unmanaged)).toBe(true);
    await first.setServices(udid, { "com.example.ios-on": false });

    const second = await bootWith({});
    const services = await second.services(udid);
    expect(services.get(unmanaged)).toBe(false);
    expect(services.get("com.example.ios-on")).toBe(false);
  });
});

describe("iOS simulators slimTurnsOff", () => {
  it("answers whether a slim boot on this worker turns off a service of any of a lease's needs", async () => {
    const cases: readonly {
      readonly slim: Settings;
      readonly needs: readonly string[];
      readonly turnsOff: boolean;
    }[] = [
      { slim: {}, needs: ["push"], turnsOff: true },
      { slim: { except: exceptAllBut("mdm") }, needs: ["push"], turnsOff: false },
      { slim: { keep: [apsd] }, needs: ["push"], turnsOff: false },
      { slim: {}, needs: ["game-center"], turnsOff: false },
      { slim: {}, needs: ["game-center", "push"], turnsOff: true },
      { slim: {}, needs: ["siri"], turnsOff: true },
      { slim: { except: exceptAllBut("mdm") }, needs: ["siri", "storekit"], turnsOff: false },
      // why: simslim manages both, so an exclude name does not turn them off (ADR 0133).
      { slim: { exclude: ["com.apple.gamed"] }, needs: ["game-center"], turnsOff: false },
      { slim: { except: exceptAllBut(), exclude: [apsd] }, needs: ["push"], turnsOff: false },
    ];
    for (const row of cases) {
      const driver = await createSlimDriver(new ScriptedProcessRunner([]), new FaultyFilesystem(), {
        bootTimeoutMs: 300_000,
        ...row.slim,
      });
      expect(driver.slimTurnsOff(row.needs), JSON.stringify(row)).toBe(row.turnsOff);
    }
    const unconfigured = await createSlimDriver(
      new ScriptedProcessRunner([]),
      new FaultyFilesystem(),
      undefined,
    );
    expect(unconfigured.slimTurnsOff(["push"]), "a driver handed no simslim").toBe(false);
  });
});
