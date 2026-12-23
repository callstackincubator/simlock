import { describe, expect, it } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../../../ports/logging/index.js";
import type { ProcessResult } from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { AdbTools } from "./adb-tools.js";
import { waitForGuestWrites } from "./guest-writes.js";

const ok = (stdout = ""): ProcessResult => ({ code: 0, stderr: "", stdout });
const refused: ProcessResult = { code: 1, stderr: "refused", stdout: "" };

/**
 * why: a guest that answers a change from memory and logs the write of its file `writesAfterMs` later, as Android does, and writes nothing when a change gives the state already there; the limit, the order of the commands and what is left on the device are only visible against a clock and a guest that keeps state.
 */
class Guest extends ScriptedProcessRunner {
  readonly markers = new Map<string, string>();
  readonly seen: { readonly at: number; readonly args: string; readonly timeoutMs: number }[] = [];
  shellEnabled = false;
  #events: { readonly at: number; readonly file: string }[] = [];

  constructor(
    private readonly clock: FakeClock,
    private readonly options: {
      readonly writesAfterMs: number;
      readonly refuses?: (args: string, nth: number) => boolean;
    },
  ) {
    super([]);
  }

  override async run(
    _command: string,
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ): Promise<ProcessResult> {
    const words = args.slice(2);
    const line = words.join(" ");
    const nth = this.seen.filter((call) => call.args === line).length;
    this.seen.push({ args: line, at: this.clock.now(), timeoutMs: options.timeoutMs });
    if (this.options.refuses?.(line, nth) === true) return refused;
    return ok(this.#answer(words));
  }

  #answer(words: readonly string[]): string {
    const [tool = "", verb = "", namespace = "", , value = ""] =
      words[0] === "shell" ? words.slice(1) : words;
    const change = this.#changes[`${tool} ${verb}`];
    if (change !== undefined) return change(namespace, value, words[3] === "-d");
    return "";
  }

  readonly #changes: Record<string, (namespace: string, value: string, read: boolean) => string> = {
    "logcat -b": (_namespace, _value, read) => (read ? this.#log() : this.#clear()),
    "pm default-state": () => this.#pm(false),
    "pm enable": () => this.#pm(true),
    "settings delete": (namespace) => {
      if (this.markers.delete(namespace)) this.#written(`settings-${index(namespace)}-0`);
      return "";
    },
    "settings put": (namespace, value) => {
      if (this.markers.get(namespace) !== value) this.#written(`settings-${index(namespace)}-0`);
      this.markers.set(namespace, value);
      return "";
    },
  };

  #pm(enabled: boolean): string {
    if (this.shellEnabled !== enabled) this.#written("package-user-0");
    this.shellEnabled = enabled;
    return "";
  }

  #clear(): string {
    // why: `logcat -c` drops what was logged; a write still to come is logged after it.
    this.#events = this.#events.filter((event) => event.at > this.clock.now());
    return "";
  }

  /** why: the changes Android answered and has not written, which a power-off now would drop. */
  unwritten(): readonly string[] {
    return this.#events.filter((event) => event.at > this.clock.now()).map((event) => event.file);
  }

  #log(): string {
    const now = this.clock.now();
    return this.#events
      .filter((event) => event.at <= now)
      .map((event) => `[${event.file},1]\n`)
      .join("");
  }

  #written(file: string): void {
    this.#events.push({ at: this.clock.now() + this.options.writesAfterMs, file });
  }
}

const index = (namespace: string) => ["global", "system", "secure"].indexOf(namespace);

function setup(options: ConstructorParameters<typeof Guest>[1]) {
  const clock = new FakeClock();
  const guest = new Guest(clock, options);
  const sink = new MemoryLogSink();
  const tools = new AdbTools({
    adb: "/sdk/adb",
    clock,
    deviceRoot: "/devices/android",
    emulator: "/sdk/emulator",
    env: () => ({}),
    processRunner: guest,
  });
  const logger = new JsonLinesLogger({ clock, sink });
  const save = async (ownForMs = Infinity) => {
    const startedAt = clock.now();
    const proveOwn = async () => {
      if (clock.now() - startedAt >= ownForMs) throw new Error("not its emulator");
    };
    const waiting = waitForGuestWrites(tools, "/sdk/adb", "emulator-5554", logger, proveOwn);
    await advanceUntil(clock, waiting, { stepMs: 500, withinMs: 120_000 });
    await waiting;
    return clock.now() - startedAt;
  };
  const warnings = () =>
    sink.records.filter((record) => record.level === "warn").map((record) => record.message);
  return { clock, guest, save, warnings };
}

// why: an ordering the surface cannot force: what is left on the device after a limit or a refused command, and the time the whole wait takes, are seen only against a guest that keeps state under a fake clock.
describe("waitForGuestWrites", () => {
  it.each([
    { reportsAfterMs: 8_000, limited: false },
    { reportsAfterMs: 10_000, limited: true },
  ])(
    "waits 60 s at most in all for a guest that reports each of its files $reportsAfterMs ms late",
    async ({ reportsAfterMs, limited }) => {
      const { guest, save, warnings } = setup({ writesAfterMs: reportsAfterMs });

      const tookMs = await save();

      expect(warnings().some((message) => message.includes("did not report writing"))).toBe(
        limited,
      );
      // why: the limit is 60 s and what is put back may take 5 s more.
      expect(tookMs).toBeLessThanOrEqual(65_000);
      const beforeTheLimit = guest.seen.filter((call) => call.at < 60_000);
      expect(
        beforeTheLimit.every((call) => call.at + call.timeoutMs <= 60_000),
        "a command that may run past the limit",
      ).toBe(true);
      expect(guest.markers.size).toBe(0);
    },
  );

  it.each([
    {
      exit: "a guest that reports nothing",
      options: { writesAfterMs: 600_000 },
    },
    {
      exit: "a log read that fails after the marker was put",
      options: {
        refuses: (args: string) => args.startsWith("logcat -b events -d"),
        writesAfterMs: 0,
      },
    },
    {
      exit: "a refused command that puts the app state back",
      options: {
        refuses: (args: string, nth: number) =>
          args.startsWith("shell pm default-state") && nth === 0,
        writesAfterMs: 0,
      },
    },
  ])(
    "leaves no marker and no explicit enabled state on the device after $exit",
    async ({ options }) => {
      const { guest, save, warnings } = setup(options);

      const tookMs = await save();

      expect(warnings().length).toBeGreaterThan(0);
      expect(tookMs).toBeLessThanOrEqual(65_000);
      expect([...guest.markers.keys()]).toEqual([]);
      expect(guest.shellEnabled).toBe(false);
    },
  );

  it("removes the marker from the disk too when the event log can no longer be cleared", async () => {
    // why: the report of the marker's own put stays in that log, and says nothing about the write of its removal 300 ms later.
    const { guest, save } = setup({
      refuses: (args, nth) => args === "logcat -b events -c" && nth > 0,
      writesAfterMs: 300,
    });

    await save();

    expect([...guest.markers.keys()]).toEqual([]);
    expect(guest.unwritten()).toEqual([]);
  });

  it.each([
    { when: "between two changes", writesAfterMs: 2_000 },
    { when: "before it puts a change back at the limit", writesAfterMs: 600_000 },
  ])(
    "stops the save and changes nothing on an emulator that took the port $when",
    async ({ writesAfterMs }) => {
      const { clock, guest, save } = setup({ writesAfterMs });
      const takenAt = clock.now() + 1_000;

      await expect(save(1_000)).rejects.toThrow("not its emulator");

      const sentToTheOther = guest.seen.filter((call) => call.at >= takenAt);
      expect(sentToTheOther.filter((call) => !call.args.startsWith("logcat -b events -d"))).toEqual(
        [],
      );
    },
  );

  it("gives a change put back just before the limit up to 5 s more to reach the disk", async () => {
    // why: six writes of 8.6 s, each seen at the next poll, leave the last one due 62.6 s in: past the limit, within the 5 s.
    const { guest, save, warnings } = setup({ writesAfterMs: 8_600 });

    await save();

    expect(warnings()).toEqual([expect.stringContaining("did not report writing package-user-0")]);
    expect(guest.unwritten()).toEqual([]);
  });

  it("waits for each change's own write, not for the one an earlier change of the same file left in the log", async () => {
    const { save } = setup({ writesAfterMs: 2_000 });

    const tookMs = await save();

    // why: three settings files put and delete a marker, and the app state changes once: seven writes, each 2 s after its change.
    expect(tookMs).toBeGreaterThanOrEqual(7 * 2_000);
  });

  it("changes the marker even when an earlier save left its own on the device", async () => {
    const { clock, guest, save, warnings } = setup({
      refuses: (args, nth) => args.startsWith("shell settings delete global") && nth < 2,
      writesAfterMs: 0,
    });
    await save();
    expect([...guest.markers.keys()]).toEqual(["global"]);
    clock.advance(1_000);

    await save();

    expect(warnings().filter((message) => message.includes("did not report"))).toEqual([]);
    expect([...guest.markers.keys()]).toEqual([]);
  });
});
