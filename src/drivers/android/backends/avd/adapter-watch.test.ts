import { describe, expect, it } from "vitest";

import { BootTimeoutError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { AdapterWatch } from "./adapter-watch.js";
import { EmulatorExitedError } from "./emulator-failures.js";
import { HostGpuRefused } from "./host-gpu.js";

const softwareLog = [
  "Graphics Adapter Vendor Google (Software)",
  "Graphics Adapter Android Emulator OpenGL ES Translator (Apple Software Renderer)",
  "",
].join("\n");
const usableLog = "Graphics Adapter Android Emulator OpenGL ES Translator (Apple M3 Pro)\n";
const exited = () => new EmulatorExitedError("exited", "code 1", ["last words"]);

function watchOver(log: string, tail: () => Promise<readonly string[]>) {
  const clock = new FakeClock();
  const usable: string[] = [];
  const watch = new AdapterWatch({
    clock,
    delay: (milliseconds) => {
      clock.advance(milliseconds);
      return Promise.resolve();
    },
    limitMs: 1_000,
    readLog: () => Promise.resolve(log),
    signal: undefined,
    startedAt: clock.now(),
    tail,
    trial: { onUsable: (adapter) => usable.push(adapter) },
  });
  return { usable, watch };
}

const outcome = async (promise: Promise<unknown>): Promise<unknown> =>
  await promise.then(
    () => "resolved",
    (error: unknown) => error,
  );

// why: an ordering the surface cannot force: the emulator's own exit or readiness lands in the microtask turns between two reads of its log, while a verdict is still being made.
describe("the adapter watch of a trial boot", () => {
  it("ends the boot with the refusal it is still making, whether the boot is ready, exits or times out", async () => {
    for (const cause of [undefined, exited(), new BootTimeoutError("simlock")]) {
      let readTail!: (lines: readonly string[]) => void;
      let tailAsked!: () => void;
      const asked = new Promise<void>((resolve) => {
        tailAsked = resolve;
      });
      const { watch } = watchOver("emulator: starting\n", () => {
        tailAsked();
        return new Promise((resolve) => {
          readTail = resolve;
        });
      });
      const running = outcome(watch.run(() => true));
      await asked;

      const concluding = outcome(watch.conclude(cause));
      readTail(["emulator: starting"]);

      const context = `cause: ${String(cause)}`;
      expect(await concluding, context).toBeInstanceOf(HostGpuRefused);
      expect(await running, context).toBeInstanceOf(HostGpuRefused);
    }
  });

  it("refuses for a software adapter its log named, though the boot has exited since, and records a usable one beside an exit", async () => {
    const software = watchOver(softwareLog, () => Promise.resolve([]));
    const refused = await outcome(software.watch.run(() => true));
    const concluded = await outcome(software.watch.conclude(exited()));

    expect(refused).toBeInstanceOf(HostGpuRefused);
    expect(concluded).toBeInstanceOf(HostGpuRefused);
    expect((concluded as HostGpuRefused).reason).toBe(
      "the emulator drew with Apple Software Renderer",
    );

    const working = watchOver(usableLog, () => Promise.resolve([]));
    const concludedWorking = await outcome(working.watch.conclude(exited()));

    expect(concludedWorking).toBe("resolved");
    expect(working.usable).toEqual(["Apple M3 Pro"]);
  });
});
