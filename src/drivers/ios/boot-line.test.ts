import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { DriverDevice } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { FakeProcessTable } from "../../ports/supervision/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { BootTimeoutError, DriverCrashError } from "../../driver-api/index.js";
import { promiseState } from "../../test-support/promise-state.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { IosSimctlDriver } from "./index.js";
import {
  copyCreate,
  listFixture,
  listInvocation,
  plantLanguageSettings,
  plantLaunchServices,
  plantSeedClone,
  RecordingLogger,
  seedUdid,
  spec,
  throwawaySeedSteps,
  throwawayUdid,
} from "./test-index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import { memorySourceDatabase, plantReadySeed } from "./testing.js";
import {
  deviceRoot,
  driverData,
  instanceId,
  overridesRoot,
  flushMicrotasks221,
  plantManagedDevice,
  simctl,
  simctlArgs,
  sourcesSetPath,
} from "./test-slim.js";
import {
  catalogListed,
  checkCall,
  done,
  lsofCalls,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  xcodeContents,
} from "./test-jail.js";

// why: B1 to B5 of #2317 drive the whole driver, so a boot's turn is proved by the `simctl` calls it makes; this file holds the line's tests.
describe("the iOS boot line", () => {
  const prepareFull = { mode: "full", purpose: "prepare" } as const;

  function deviceNamed(index: number, runtimeId: string = driverData.runtimeId): DriverDevice {
    const udid = `00000000-0000-0000-0000-00000000000${String(index)}`;
    const data = { ...driverData, name: `simlock-device-${String(index)}`, runtimeId, udid };
    return { address: udid, deviceId: udid, driverData: data };
  }

  /** why: answers every call, with the scripted answer for an argv a case names, and records the `simctl` verbs, so the order `simctl` saw is the test's evidence and an unscripted call is never an error. */
  function recordingRunner(
    script: readonly ScriptedProcessExpectation[] = [],
    holds: (args: readonly string[]) => Promise<void> | undefined = () => undefined,
  ): ProcessRunner & { readonly verbs: string[] } {
    const verbs: string[] = [];
    const key = (command: string, args: readonly (string | RegExp)[]) =>
      [command, ...args.map(String)].join(" ");
    return {
      verbs,
      run: () => Promise.reject(new Error("the driver runs commands through spawn")),
      spawn(command, args, options) {
        if (command === "xcrun") {
          const [verb, udid] = args.slice(3);
          verbs.push(`${String(verb)} ${String(udid).slice(-1)}`);
        }
        const scripted = script.find(
          (entry) => key(String(entry.match.command), entry.match.args) === key(command, args),
        );
        const handle = new ScriptedProcessRunner([
          { ...scripted, match: { command, args: [...args] } },
        ]).spawn(command, args, options);
        const hold = holds(args);
        if (hold === undefined) return handle;
        return {
          pid: handle.pid,
          stdout: handle.stdout,
          stderr: handle.stderr,
          kill: (signal) => handle.kill(signal),
          unref: () => handle.unref(),
          wait: async () => {
            await hold;
            return await handle.wait();
          },
        };
      },
      spawnStreaming: () => {
        throw new Error("the driver streams nothing here");
      },
    };
  }

  async function lineDriver(
    runner: ProcessRunner,
    clock: FakeClock,
    config: NonNullable<Parameters<typeof IosSimctlDriver.create>[0]["config"]> = {},
    extra: {
      readonly database?: SqliteDatabase;
      readonly filesystem?: MemoryFilesystem;
      readonly processTable?: FakeProcessTable;
      readonly logger?: Logger;
    } = {},
  ) {
    const filesystem = extra.filesystem ?? new MemoryFilesystem();
    await plantManagedDevice(filesystem);
    await plantSeedClone(filesystem);
    await plantLanguageSettings(filesystem);
    return await IosSimctlDriver.create({
      database: extra.database ?? (await memorySourceDatabase()),
      driverConfig: { deviceRoot },
      instanceId,
      simlockHome: "/home/.simlock",
      clock,
      filesystem,
      idGenerator: { generate: () => "device-1" },
      launchdOverridesRoot: overridesRoot,
      ...(extra.processTable === undefined ? {} : { processTable: extra.processTable }),
      ...(extra.logger === undefined ? {} : { logger: extra.logger }),
      processRunner: runner,
      config: { slim: { bootTimeoutMs: 600_000, categories: ["widgets"] }, ...config },
    });
  }

  const full = { options: prepareFull, runtimeId: driverData.runtimeId } as const;
  const slim = {
    options: { mode: "slim", purpose: "prepare" },
    runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
  } as const;
  const recover = {
    options: { mode: "full", purpose: "recover" },
    runtimeId: driverData.runtimeId,
  } as const;
  const bootOf = (index: number) => [
    `boot ${String(index)}`,
    `bootstatus ${String(index)}`,
    `listapps ${String(index)}`,
  ];

  it.each([
    { title: "two full prepares", calls: [full, full], expected: [...bootOf(1), ...bootOf(2)] },
    {
      title: "two slim prepares",
      calls: [slim, slim],
      expected: [...bootOf(1), "spawn 1", ...bootOf(2), "spawn 2"],
    },
    {
      title: "three at once",
      calls: [full, full, full],
      expected: [...bootOf(1), ...bootOf(2), ...bootOf(3)],
    },
    {
      title: "a recover and a prepare",
      calls: [recover, full],
      expected: [...bootOf(1), ...bootOf(2)],
    },
  ])(
    "makeReady on several iOS devices at once boots them one at a time, in the order the calls reached the line, and each call resolves with its device: $title",
    async ({ calls, expected }) => {
      const devices = calls.map((call, index) => deviceNamed(index + 1, call.runtimeId));
      const clock = new FakeClock();
      const runner = recordingRunner();
      const driver = await lineDriver(runner, clock);

      const ready = Promise.all(
        devices.map((device, index) => driver.makeReady(device, calls[index]!.options)),
      );
      await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });

      expect((await ready).map((device) => device.deviceId)).toEqual(
        devices.map((device) => device.deviceId),
      );
      expect(runner.verbs.filter((verb) => !verb.startsWith("rename"))).toEqual(expected);
    },
  );

  it("makeReady renames the next device while the one before it boots, since a rename is outside the line", async () => {
    const [a, b] = [deviceNamed(1), deviceNamed(2)] as const;
    const clock = new FakeClock();
    const runner = recordingRunner();
    const driver = await lineDriver(runner, clock);

    const ready = Promise.all([driver.makeReady(a, prepareFull), driver.makeReady(b, prepareFull)]);
    await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });

    expect(runner.verbs.indexOf("rename 2")).toBeLessThan(runner.verbs.indexOf("listapps 1"));
  });

  const simctlCommand = (...args: string[]) => ({ command: "xcrun", args: simctlArgs(...args) });
  const udid1 = deviceNamed(1).deviceId;
  const refused = { code: 1, stderr: "Unable to boot device", stdout: "" };

  /** why: the sandboxed driver of `index-sandbox-boot.test.ts`, with a's simulator planted; b is planted but its sandbox is not checked, so b fails after its boot and only b's boot starting is asserted. */
  async function sandboxedDriver(runner: ProcessRunner, clock: FakeClock) {
    const filesystem = new MemoryFilesystem();
    await plantBootFiles(filesystem);
    await filesystem.mkdirp(`${deviceRoot}/${deviceNamed(2).deviceId}/data`);
    const table = new FakeProcessTable();
    plantProcesses(table);
    return await startSandboxed(runner, { clock, processTable: table }, filesystem);
  }

  const sandboxScript = [
    ...platformCalls(),
    catalogListed(),
    {
      match: { command: "xcode-select", args: ["-p"] },
      result: done(`${xcodeContents}/Developer\n`),
    },
    lsofCalls(500),
    checkCall(1, "simlock-jail: not sandboxed: 501\n"),
  ];

  it.each([
    {
      title: "a boot that hangs to the full time limit",
      calls: [full, full],
      script: [{ match: simctlCommand("boot", udid1), hangs: true }],
      failure: BootTimeoutError,
      sandboxed: false,
    },
    {
      title: "a boot that exits non-zero",
      calls: [full, full],
      script: [{ match: simctlCommand("boot", udid1), result: refused }],
      failure: DriverCrashError,
      sandboxed: false,
    },
    {
      title: "a slim readback that hangs",
      calls: [slim, slim],
      script: [
        {
          match: simctlCommand("spawn", udid1, "launchctl", "print-disabled", "system"),
          hangs: true,
        },
      ],
      failure: undefined,
      sandboxed: false,
    },
    {
      title: "a sandboxed boot whose check fails, after its shutdown",
      calls: [full, full],
      script: sandboxScript,
      failure: DriverCrashError,
      sandboxed: true,
    },
  ])(
    "a boot in the line that fails fails its call as today, and the next waiting boot then starts: $title",
    async ({ calls, failure, sandboxed, script }) => {
      const [a, b] = calls.map((call, index) => deviceNamed(index + 1, call.runtimeId)) as [
        DriverDevice,
        DriverDevice,
      ];
      const clock = new FakeClock();
      const runner = recordingRunner(script);
      const driver = await (sandboxed ? sandboxedDriver : lineDriver)(runner, clock);

      const first = driver.makeReady(a, calls[0]!.options).then(
        (device) => ({ device }),
        (error: unknown) => ({ error }),
      );
      const second = driver.makeReady(b, calls[1]!.options).then(
        (device) => device.deviceId,
        () => "failed",
      );
      await advanceUntil(clock, Promise.all([first, second]), {
        withinMs: 700_000,
        stepMs: 10_000,
      });

      const outcome = await first;
      if (failure === undefined) {
        expect(outcome).toMatchObject({ device: { mode: "slim" } });
      } else {
        expect((outcome as { error?: unknown }).error).toBeInstanceOf(failure);
      }
      expect(await second).toBe(sandboxed ? "failed" : b.deviceId);
      const lastOfA = runner.verbs.findLastIndex((verb) => verb.endsWith(" 1"));
      expect(runner.verbs.indexOf("boot 2")).toBeGreaterThan(lastOfA);
    },
  );

  it.each([
    {
      title: "ios.full.bootTimeoutMs",
      call: full,
      config: { full: { bootTimeoutMs: 300_000 } },
      limitMs: 300_000,
    },
    {
      title: "ios.slim.bootTimeoutMs",
      call: slim,
      config: { slim: { bootTimeoutMs: 250_000, categories: ["widgets"] } },
      limitMs: 250_000,
    },
  ])(
    "a boot that waited in the line gets its whole time limit from when its turn starts: $title",
    async ({ call, config, limitMs }) => {
      const [a, b] = [deviceNamed(1, call.runtimeId), deviceNamed(2, call.runtimeId)] as const;
      const clock = new FakeClock();
      const waited = 200_000;
      const runner = recordingRunner([
        { match: simctlCommand("listapps", a.deviceId), onSpawn: () => clock.advance(waited) },
        { match: simctlCommand("boot", b.deviceId), hangs: true },
      ]);
      const driver = await lineDriver(runner, clock, config);

      const first = driver.makeReady(a, call.options);
      const second = driver.makeReady(b, call.options).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(runner.verbs).toContain("boot 2"));
      await first;
      const turnStart = clock.now();
      expect(turnStart, "a held the line for 200 s of the clock").toBe(waited);
      const secondState = promiseState(second);

      clock.advance(limitMs - 1);
      await flushMicrotasks221();
      expect(secondState.state, "just before its own limit, b still waits").toBe("pending");

      clock.advance(1);
      expect(await second).toBeInstanceOf(BootTimeoutError);
    },
  );

  it("ios.simulator.maxConcurrentBoots lets that many boots run together and the next one waits", async () => {
    const devices = [1, 2, 3].map((index) => deviceNamed(index));
    const clock = new FakeClock();
    const runner = recordingRunner();
    const driver = await lineDriver(runner, clock, {
      simulator: { audio: true, createTimeoutMs: 30_000, headless: true, maxConcurrentBoots: 2 },
    });

    const ready = Promise.all(devices.map((device) => driver.makeReady(device, prepareFull)));
    await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });
    await ready;

    const at = (verb: string) => runner.verbs.indexOf(verb);
    expect(at("boot 2"), "a and b boot before either's bootstatus").toBeLessThan(
      at("bootstatus 1"),
    );
    expect(at("boot 2")).toBeLessThan(at("bootstatus 2"));
    expect(at("boot 3"), "c waits for one of them to end its last readiness step").toBeGreaterThan(
      Math.min(at("listapps 1"), at("listapps 2")),
    );
  });

  it("a seed's throwaway boot takes its turn in the same line, so a lease boots after the throwaway's last readiness step", async () => {
    const a = deviceNamed(1);
    const clock = new FakeClock();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = recordingRunner(
      [
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        ...throwawaySeedSteps(),
      ],
      (args) => (args.includes("listapps") && args.includes(throwawayUdid) ? held : undefined),
    );
    const driver = await lineDriver(runner, clock);

    const seed = driver.ensureSeed?.(spec);
    await vi.waitFor(() => expect(runner.verbs).toContain("boot b"));
    const lease = driver.makeReady(a, prepareFull);
    await flushMicrotasks221();
    expect(runner.verbs, "the lease waits while the throwaway holds the line").not.toContain(
      "boot 1",
    );

    release();
    await advanceUntil(clock, Promise.all([seed, lease]), { withinMs: 10_000, stepMs: 1_000 });

    expect(runner.verbs.indexOf("boot 1")).toBeGreaterThan(runner.verbs.indexOf("listapps b"));
  });

  it("a settle's boot takes its turn in the same line and gives it back when the boot ends, so a lease boots during the settle's idle wait", async () => {
    const copyUdid = "00000000-0000-0000-0000-0000000000cc";
    const settledUdid = "00000000-0000-0000-0000-0000000000dd";
    const quick = {
      deviceTypeId: driverData.deviceTypeId,
      lineage: ["AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB"],
      runtimeId: driverData.runtimeId,
      udid: seedUdid,
    };
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
    await plantLaunchServices(filesystem, `${sourcesSetPath}/${seedUdid}`);
    await plantLaunchServices(filesystem, `${sourcesSetPath}/${settledUdid}`);
    const table = new FakeProcessTable();
    table.set([
      {
        command: `/Runtimes/iOS.simruntime/usr/libexec/launchd_sim ${join(deviceRoot, copyUdid)}/data/var/run/launchd_bootstrap.plist`,
        cpuSeconds: 1,
        pid: 100,
        ppid: 1,
      },
    ]);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const clock = new FakeClock();
    const runner = recordingRunner(
      [
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        { match: copyCreate(), result: { code: 0, stderr: "", stdout: `${copyUdid}\n` } },
        {
          match: simctl("clone", copyUdid, "simlock-seed-device-1", sourcesSetPath),
          result: { code: 0, stderr: "", stdout: `${settledUdid}\n` },
        },
      ],
      (args) => (args.includes("listapps") && args.includes(copyUdid) ? held : undefined),
    );
    const driver = await lineDriver(
      runner,
      clock,
      {},
      {
        database: plantReadySeed(await memorySourceDatabase(), quick),
        filesystem,
        processTable: table,
      },
    );
    const quickSourceId = `planted-${seedUdid}-${driverData.runtimeId}`;

    const settle = driver.settleSeed?.(quickSourceId, { signal: new AbortController().signal });
    await vi.waitFor(() => expect(runner.verbs).toContain("listapps c"));
    const lease = driver.makeReady(deviceNamed(1), prepareFull);
    await flushMicrotasks221();
    expect(runner.verbs, "the lease waits while the settle's boot holds the line").not.toContain(
      "boot 1",
    );

    release();
    await advanceUntil(clock, lease, { withinMs: 10_000, stepMs: 1_000 });
    expect(
      promiseState(settle as Promise<unknown>).state,
      "the lease is ready while the settle still waits for idle",
    ).toBe("pending");

    await advanceUntil(clock, settle as Promise<unknown>, { withinMs: 1_200_000, stepMs: 2_000 });
    expect(runner.verbs.indexOf("boot 1")).toBeGreaterThan(runner.verbs.indexOf("listapps c"));
    expect(runner.verbs.indexOf("boot 1")).toBeLessThan(runner.verbs.indexOf("shutdown c"));
  });

  const lineLogs = (waitedMs: number) => [
    `ios boot line: ${deviceNamed(1).deviceId} turn started after 0 ms waiting`,
    `ios boot line: ${deviceNamed(1).deviceId} turn ended after 7000 ms`,
    `ios boot line: ${deviceNamed(2).deviceId} turn started after ${String(waitedMs)} ms waiting`,
    `ios boot line: ${deviceNamed(2).deviceId} turn ended after 0 ms`,
  ];

  it.each([
    { title: "two prepares at once", result: undefined },
    { title: "a failed boot still logs its end", result: refused },
  ])(
    "the driver logs, at debug, each turn a boot takes and gives back: $title",
    async ({ result }) => {
      const [a, b] = [deviceNamed(1), deviceNamed(2)] as const;
      const clock = new FakeClock();
      const logger = new RecordingLogger();
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runner = recordingRunner(
        result === undefined ? [] : [{ match: simctlCommand("boot", a.deviceId), result }],
        (args) => (args.includes("boot") && args.includes(a.deviceId) ? held : undefined),
      );
      const driver = await lineDriver(runner, clock, {}, { logger });

      const ready = Promise.allSettled([
        driver.makeReady(a, prepareFull),
        driver.makeReady(b, prepareFull),
      ]);
      await flushMicrotasks221();
      clock.advance(7_000);
      release();
      await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });
      await ready;

      expect(logger.debugs.filter((line) => line.startsWith("ios boot line:"))).toEqual(
        lineLogs(7_000),
      );
    },
  );

  it.each([{ line: "started" }, { line: "ended" }])(
    "a log sink that throws on the $line line does not keep the turn: the next boots still run",
    async ({ line }) => {
      const devices = [1, 2, 3].map((index) => deviceNamed(index));
      const clock = new FakeClock();
      let thrown = false;
      const logger = new RecordingLogger();
      logger.debug = (message: string) => {
        if (!thrown && message.startsWith("ios boot line:") && message.includes(` turn ${line} `)) {
          thrown = true;
          throw new Error("the sink is gone");
        }
      };
      const runner = recordingRunner();
      const driver = await lineDriver(
        runner,
        clock,
        {
          simulator: {
            audio: true,
            createTimeoutMs: 30_000,
            headless: true,
            maxConcurrentBoots: 1,
          },
        },
        { logger },
      );

      const ready = Promise.allSettled(
        devices.map((device) => driver.makeReady(device, prepareFull)),
      );
      await advanceUntil(clock, ready, { withinMs: 10_000, stepMs: 1_000 });
      await ready;

      expect(thrown, "the sink threw once").toBe(true);
      expect(runner.verbs).toEqual(
        expect.arrayContaining(["boot 2", "listapps 2", "boot 3", "listapps 3"]),
      );
    },
  );
});
