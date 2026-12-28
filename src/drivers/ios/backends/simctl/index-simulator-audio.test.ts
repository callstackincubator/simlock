import { iosDriverOver } from "../../test-driver.js";
import { afterEach, expect, describe, it } from "vitest";
import {
  type ProcessHandle,
  type ProcessResult,
  type ProcessRunOptions,
} from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { promiseState } from "../../../../test-support/promise-state.js";
import { type SilenceFailedFact } from "../../index.js";
import { memorySourceDatabase } from "../../testing.js";
import {
  exceptAllBut,
  deviceRoot,
  sourcesSetPath,
  driverData,
  simctlArgs,
  simctl,
  instanceId,
  overridesRoot,
  waitForCalls,
  flushMicrotasks221,
} from "../../test-slim.js";
import { UNSCOPED_LEGACY_CALLS, scopedRunners } from "../../test-index.js";

/**
 * why: The one global invariant, asserted over everything every test in this file recorded
 * rather than per call site: scoping is what makes ownership provable, so a spawn that
 * reached `xcrun` without `simctl --set <root>` in front of it would address the machine's
 * default device set (safety rule 8). Per-test argv equality proves today's calls are
 * scoped; only this proves the next one added is, whether or not it goes through
 * `#invokeSimctl`.
 */
afterEach(() => {
  for (const call of scopedRunners.splice(0).flatMap((runner) => runner.calls)) {
    // why: Not every spawn addresses a device: `xcodebuild -downloadPlatform` installs a runtime
    // and has no device set to point at. The invariant is about the calls that *do* -- a
    // `simctl` that reached the machine's default set is the leak this guards.
    if (call.command !== "xcrun" || call.args[0] !== "simctl") continue;
    if (UNSCOPED_LEGACY_CALLS.has(call.args.join(" "))) continue;
    expect(call.args.slice(0, 2)).toEqual(["simctl", "--set"]);
    expect([deviceRoot, sourcesSetPath]).toContain(call.args[2]);
  }
});

/** why: only a prepare boot renames the simulator, so only its script holds the rename. */
function renameStep(purpose: "prepare" | "recover") {
  return purpose === "prepare"
    ? [{ match: simctl("rename", driverData.udid, driverData.name) }]
    : [];
}

describe("iOS simulators simulator audio", () => {
  const volumeState = "com.apple.springboard.volumestate";
  const udid = driverData.udid;
  const slimData = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };

  const silence = [
    simctlArgs("spawn", udid, "notifyutil", "-g", volumeState),
    simctlArgs("spawn", udid, "notifyutil", "-s", volumeState, "0"),
    simctlArgs("spawn", udid, "notifyutil", "-p", volumeState),
  ];
  const renameCall = simctlArgs("rename", udid, driverData.name);
  const bootCalls = [
    simctlArgs("boot", udid),
    simctlArgs("bootstatus", udid, "-b"),
    simctlArgs("listapps", udid),
  ];

  it.each([
    {
      name: "prepare",
      options: { mode: "full", purpose: "prepare" } as const,
      expected: [renameCall, ...bootCalls, ...silence],
    },
    {
      name: "recover",
      options: { mode: "full", purpose: "recover" } as const,
      expected: [...bootCalls, ...silence],
    },
    {
      name: "a slim prepare",
      data: slimData,
      options: { mode: "slim", purpose: "prepare" } as const,
      expected: [renameCall, ...bootCalls, ...silence],
    },
    {
      name: "the setting true",
      audio: true,
      options: { mode: "full", purpose: "prepare" } as const,
      expected: [renameCall, ...bootCalls],
    },
    {
      name: "a volume command that fails",
      volume: { code: 1, stderr: "boom", stdout: "" },
      options: { mode: "full", purpose: "prepare" } as const,
      expected: [renameCall, ...bootCalls, ...silence.slice(0, 2)],
      failure: "boom",
    },
    {
      name: "a volume command that times out",
      volume: "hangs" as const,
      options: { mode: "full", purpose: "prepare" } as const,
      expected: [renameCall, ...bootCalls, ...silence.slice(0, 2)],
      failure: "timed out",
    },
  ])(
    "sets a simulator's volume to 0 before handing it on when ios.simulator.audio is false: $name",
    async (c) => {
      const data = c.data ?? driverData;
      const silenceCall = (index: number, result?: ProcessResult) => ({
        match: { args: silence[index]!, command: "xcrun" },
        ...(result === undefined ? {} : { result }),
      });
      const publishedCall = silenceCall(0, {
        code: 0,
        stderr: "",
        stdout: `${volumeState} 60\n`,
      });
      const runner = new ScriptedProcessRunner([
        ...renameStep(c.options.purpose),
        { match: simctl("boot", udid) },
        { match: simctl("bootstatus", udid, "-b") },
        { match: simctl("listapps", udid) },
        ...(c.audio === true
          ? []
          : c.volume === "hangs"
            ? [publishedCall, { ...silenceCall(1), hangs: true }]
            : c.volume !== undefined
              ? [publishedCall, silenceCall(1, c.volume)]
              : [publishedCall, silenceCall(1), silenceCall(2)]),
      ]);
      scopedRunners.push(runner);
      const clock = new FakeClock();
      const failures: SilenceFailedFact[] = [];
      const driver = await iosDriverOver({
        clock,
        database: await memorySourceDatabase(),
        driverConfig: { deviceRoot },
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        launchdOverridesRoot: overridesRoot,
        onSilenceFailed: (fact) => failures.push(fact),
        processRunner: runner,
        simlockHome: "/home/.simlock",
        config: {
          simulator: { audio: c.audio ?? false, createTimeoutMs: 30_000, headless: true },
          slim: { bootTimeoutMs: 300_000, except: exceptAllBut("widgets") },
        },
      });

      const ready = driver.makeReady(
        { address: udid, deviceId: udid, driverData: data },
        c.options,
      );
      if (c.volume === "hangs") {
        const state = promiseState(ready);
        await waitForCalls(runner, c.expected.length);
        clock.advance(29_999);
        await flushMicrotasks221();
        expect(state.state).toBe("pending");
        clock.advance(1);
        await flushMicrotasks221();
        expect(state.state).toBe("fulfilled");
      }
      const device = await ready;

      expect(device.address).toBe(udid);
      expect(runner.calls.map((call) => call.args)).toEqual(c.expected);
      expect(failures).toEqual(
        c.failure === undefined ? [] : [{ deviceId: udid, detail: c.failure }],
      );
    },
  );

  /**
   * why: SpringBoard's volume state as `notifyutil` reads it inside the simulator: unset reads 0,
   * SpringBoard publishes 60 once, `publishAfterMs` after `bootstatus -b` ends, over whatever is
   * there, and a later `-s` holds (measured on iOS 27.2, 26.5 and 18.4 in #2685).
   */
  class SimulatorVolume extends ScriptedProcessRunner {
    readonly #clock: FakeClock;
    #failedReads: number;
    readonly #writes: { readonly at: number; readonly value: string }[] = [];

    constructor(clock: FakeClock, publishAfterMs: number | undefined, failedReads: number) {
      super([
        { match: simctl("rename", udid, driverData.name) },
        { match: simctl("boot", udid) },
        {
          match: simctl("bootstatus", udid, "-b"),
          onSpawn: () => {
            if (publishAfterMs !== undefined) {
              this.#writes.push({ at: clock.now() + publishAfterMs, value: "60" });
            }
          },
        },
        { match: simctl("listapps", udid) },
      ]);
      this.#clock = clock;
      this.#failedReads = failedReads;
    }

    /** why: the state once every write has landed, SpringBoard's included. */
    finalState(): string {
      return [...this.#writes].sort((left, right) => left.at - right.at).at(-1)?.value ?? "unset";
    }

    override spawn(
      command: string,
      args: readonly string[],
      options: ProcessRunOptions = {},
    ): ProcessHandle {
      const at = args.indexOf("notifyutil");
      if (at === -1) return super.spawn(command, args, options);
      this.calls.push({ args: [...args], command, options });
      const [flag, key, value] = args.slice(at + 1);
      let result: ProcessResult = { code: 0, stderr: "", stdout: "" };
      if (flag === "-g") {
        const now = this.#clock.now();
        const state =
          this.#writes
            .filter((write) => write.at <= now)
            .sort((left, right) => left.at - right.at)
            .at(-1)?.value ?? "0";
        this.#failedReads -= 1;
        result =
          this.#failedReads >= 0
            ? { code: 1, stderr: "boom\n", stdout: "" }
            : { code: 0, stderr: "", stdout: `${key ?? ""} ${state}\n` };
      } else if (flag === "-s" && value !== undefined) {
        this.#writes.push({ at: this.#clock.now(), value });
      }
      return new ScriptedProcessRunner([{ match: { args, command }, result }]).spawn(
        command,
        args,
        options,
      );
    }
  }

  it.each([
    {
      name: "the simulator publishes its volume 2.5 s after bootstatus",
      publishAfterMs: 2_500,
      failures: [],
    },
    {
      name: "the simulator published its volume before bootstatus ended",
      publishAfterMs: 0,
      failures: [],
    },
    {
      name: "the simulator never publishes its volume",
      publishAfterMs: undefined,
      failures: [{ deviceId: udid, detail: expect.stringContaining("not published") }],
    },
    {
      name: "a busy simulator publishes its volume 29 s after bootstatus",
      publishAfterMs: 29_000,
      failures: [],
    },
    {
      name: "the first volume read fails",
      publishAfterMs: 2_500,
      failedReads: 1,
      failures: [],
    },
    {
      name: "every volume read fails",
      publishAfterMs: 2_500,
      failedReads: Number.POSITIVE_INFINITY,
      failures: [{ deviceId: udid, detail: expect.stringMatching(/not published.*boom/) }],
    },
  ])(
    "sets a simulator's volume to 0 after the simulator publishes its own, and reports when it does not, when ios.simulator.audio is false: $name",
    async (c) => {
      const clock = new FakeClock();
      const runner = new SimulatorVolume(clock, c.publishAfterMs, c.failedReads ?? 0);
      scopedRunners.push(runner);
      const failures: SilenceFailedFact[] = [];
      const driver = await iosDriverOver({
        clock,
        database: await memorySourceDatabase(),
        driverConfig: { deviceRoot },
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        launchdOverridesRoot: overridesRoot,
        onSilenceFailed: (fact) => failures.push(fact),
        processRunner: runner,
        simlockHome: "/home/.simlock",
        config: {
          simulator: { audio: false, createTimeoutMs: 30_000, headless: true },
          slim: { bootTimeoutMs: 300_000, except: exceptAllBut("widgets") },
        },
      });

      const ready = driver.makeReady(
        { address: udid, deviceId: udid, driverData },
        { mode: "full", purpose: "prepare" },
      );
      await advanceUntil(clock, ready, { withinMs: 60_000, stepMs: 100 });
      await expect(ready).resolves.toMatchObject({ address: udid });

      expect(failures).toEqual(c.failures);
      expect(runner.finalState(), "the volume once the simulator has published its own").toBe("0");
      expect(runner.calls.at(-1)?.args).toEqual(silence[2]);
    },
  );
});
