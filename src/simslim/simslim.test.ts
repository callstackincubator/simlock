import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SLIM_FEATURE_NAMES } from "../contract/slim-features/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryLogSink, JsonLinesLogger } from "../ports/logging/index.js";
import { NodeProcessRunner } from "../ports/process/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { startSimslim } from "./index.js";
import {
  type Fault,
  FakeSimslim,
  RECORDED,
  SIMSLIM_PROGRAM,
  SLIM_CATEGORY_NAMES,
  startFakeSimslim,
} from "./test-simslim.js";
import { SIMSLIM_VERSION } from "./testing.js";

const udid = "00000000-0000-0000-0000-000000000001";
const settingsFile = FakeSimslim.settingsFile(udid);
const lease = { deviceSet: "/Devices", except: [], needs: [], settingsFile, udid };

const shipped = fileURLToPath(
  new URL("../../vendor/simslim/simslim-darwin-arm64", import.meta.url),
);

/** why: the memory filesystem keeps no mode, so the ones asked for are noted. */
class RecordingFilesystem extends MemoryFilesystem {
  readonly modes: Record<string, number | undefined> = {};

  override async mkdirp(...[path, options]: Parameters<MemoryFilesystem["mkdirp"]>) {
    this.modes[path] = options?.mode;
    await super.mkdirp(path, options);
  }

  override async writeFileAtomic(
    ...[path, contents, options]: Parameters<MemoryFilesystem["writeFileAtomic"]>
  ) {
    this.modes[path] = options?.mode;
    await super.writeFileAtomic(path, contents, options);
  }
}

describe("simslim", () => {
  // why: every other test here and in the iOS driver rests on these recordings, so a vendored program that answers otherwise must fail one of them.
  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64" || !existsSync(shipped))(
    "is recorded as the vendored program answers today",
    async () => {
      const runner = new NodeProcessRunner();
      const answer = async (...args: string[]) =>
        (await runner.run(shipped, args, { timeoutMs: 10_000 })).stdout;
      // why: the commit hook lays the recorded JSON out anew, so its values are compared and not its text.
      const values = (text: string): unknown => JSON.parse(text);

      expect(await answer("version")).toBe(RECORDED.version);
      expect(values(await answer("profiles", "--json"))).toEqual(values(RECORDED.profiles));
      expect(values(await answer("doctor", "--list", "--json"))).toEqual(
        values(RECORDED.doctorList),
      );
    },
  );

  it("knows the features a lease may name in --needs, and no other", () => {
    const recorded = JSON.parse(RECORDED.doctorList) as { id: string }[];

    expect(recorded.map(({ id }) => id).sort()).toEqual([...SLIM_FEATURE_NAMES].sort());
  });

  it("is available once the shipped program answered its three calls, none of which sees the daemon's SIMSLIM_ variables", async () => {
    const { program, simslim } = await startFakeSimslim({
      environment: { HOME: "/Users/me", SIMSLIM_DEVICE_SETS: "/other" },
      settings: { except: ["store"] },
    });

    expect(simslim.unavailable).toBeUndefined();
    expect(simslim.warnings).toEqual([]);
    expect(simslim.slimCategories).toEqual(SLIM_CATEGORY_NAMES.filter((name) => name !== "store"));
    expect(program.calls.map(({ args }) => args.join(" ")).sort()).toEqual([
      "doctor --list --json",
      "profiles --json",
      "version",
    ]);
    for (const { env } of program.calls) expect(env).toEqual({ HOME: "/Users/me" });
  });

  it("says why it cannot run, once its start-up calls failed twice, and names itself, the fix and no setting", async () => {
    const exits = (stderr: string): Fault => ({ code: 1, stderr, stdout: "" });
    const says = (stdout: string): Fault => ({ code: 0, stderr: "", stdout });
    const cases: readonly [Partial<Record<"version" | "profiles" | "doctor", Fault>>, string][] = [
      [{ version: "not-executable" }, "it may not be executed"],
      [
        { version: { code: null, signal: "SIGKILL", stderr: "", stdout: "" } },
        "it was ended by SIGKILL",
      ],
      [
        { version: says("simslim 0.18.0\n") },
        `it is version 0.18.0, and this Simlock works with ${SIMSLIM_VERSION}`,
      ],
      [
        { profiles: exits("simslim: no profiles today\n") },
        "its answer to `profiles --json` cannot be used: exit 1: no profiles today",
      ],
      [
        { doctor: says("[]\n") },
        "its answer to `doctor --list --json` cannot be used: it has another shape",
      ],
      [
        { profiles: says(`[{"id":"widgets","labels":"com.apple.chronod"}]`) },
        "its answer to `profiles --json` cannot be used: it has another shape",
      ],
    ];
    for (const [faults, why] of cases) {
      const { program, simslim } = await startFakeSimslim({ faults });

      expect(simslim.unavailable).toBe(why);
      expect(simslim.slimCategories).toEqual([]);
      expect(simslim.warnings).toEqual([
        {
          code: "simslim-unavailable",
          message: `iOS leases cannot be slim: simslim could not run (${why}). Allow or reinstall it, then restart the daemon.`,
        },
      ]);
      const [broken] = Object.keys(faults);
      expect(program.calls.filter(({ args }) => args[0] === broken).length).toBe(
        why.startsWith("it is version") ? 1 : 2,
      );
      await expect(simslim.write(lease)).rejects.toThrow(`simslim could not run (${why})`);
    }
  });

  it("is unavailable with the path when the program is not in the package, and writes that to the daemon log", async () => {
    const sink = new MemoryLogSink();
    const filesystem = new MemoryFilesystem();
    const simslim = startSimslim({
      clock: new FakeClock(),
      deviceSet: undefined,
      environment: {},
      filesystem,
      logger: new JsonLinesLogger({ clock: new FakeClock(), level: "warn", module: "t", sink }),
      processRunner: new FakeSimslim(filesystem),
      program: SIMSLIM_PROGRAM,
      settings: {},
    });
    await simslim.ready;

    expect(simslim.unavailable).toBe(`${SIMSLIM_PROGRAM} is missing`);
    expect(sink.records.map(({ message }) => message).join("\n")).toContain(
      `iOS leases cannot be slim: simslim could not run (${SIMSLIM_PROGRAM} is missing)`,
    );
  });

  it("gives up a program that hangs after 10 s twice, and at once when the daemon stops", async () => {
    const start = async (clock: FakeClock) => {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/opt/simlock/vendor/simslim");
      await filesystem.writeFileAtomic(SIMSLIM_PROGRAM, "");
      const program = new FakeSimslim(filesystem);
      program.faults.version = "hangs";
      const simslim = startSimslim({
        clock,
        deviceSet: undefined,
        environment: {},
        filesystem,
        logger: new JsonLinesLogger({
          clock,
          level: "warn",
          module: "t",
          sink: new MemoryLogSink(),
        }),
        processRunner: program,
        program: SIMSLIM_PROGRAM,
        settings: {},
      });
      return simslim;
    };

    const clock = new FakeClock(0);
    const hung = await start(clock);
    await advanceUntil(clock, hung.ready, { stepMs: 1_000, withinMs: 30_000 });
    expect(clock.now()).toBe(20_000);
    expect(hung.unavailable).toBe("it did not answer `version` within 10 s");

    const stopped = await start(new FakeClock(0));
    stopped.stop();
    await stopped.ready;
    expect(stopped.unavailable).toBe("it was stopped with the daemon");
  });

  it("is unavailable for a device root simslim would read as another folder, names the setting, and starts nothing", async () => {
    for (const deviceSet of ["/Volumes/a,b/ios", "/Volumes/ios "]) {
      const { program, simslim } = await startFakeSimslim({ deviceSet });

      const why = `it cannot take the device root "${deviceSet}", which has a comma or ends in a space`;
      expect(simslim.unavailable).toBe(why);
      expect(simslim.warnings).toEqual([
        {
          code: "simslim-unavailable",
          message: `iOS leases cannot be slim: simslim could not run (${why}). Set drivers.ios.deviceRoot to a path without one, then restart the daemon.`,
        },
      ]);
      expect(program.calls).toEqual([]);
    }
    const spaced = await startFakeSimslim({ deviceSet: "/Volumes/my disk/ios" });
    expect(spaced.simslim.unavailable).toBeUndefined();
  });

  it("judges a simulator by the check when the write could not be started, and trusts neither when the check cannot be started either", async () => {
    const written = "simslim could not write its settings: it may not be executed";
    const checked = "simslim could not check it: it may not be executed";
    const { program, simslim } = await startFakeSimslim();
    const verdict = async (needs: readonly string[]) =>
      (await simslim.write({ ...lease, needs })).check();
    for (const [needs, matching, unchecked] of [
      [[], { detail: written, kind: "slim" }, "full"],
      [["push"], { detail: written, kind: "refused" }, "refused"],
    ] as const) {
      delete program.faults.on;
      await verdict(needs);
      program.faults.on = "not-executable";
      expect(await verdict(needs)).toEqual(matching);

      program.faults.verify = "not-executable";
      expect(await verdict(needs)).toEqual({
        detail: `${written}; ${checked}`,
        kind: unchecked,
      });
      delete program.faults.verify;
    }
  });

  it("stops reading a program that prints without end, at its start and in a check", async () => {
    const start = await startFakeSimslim({ faults: { version: "endless" } });
    expect(start.simslim.unavailable).toBe("it answered without end");

    const { simslim } = await startFakeSimslim({ faults: { verify: "endless" } });
    expect(await (await simslim.write(lease)).check()).toEqual({
      detail: "simslim could not check it: it answered without end",
      kind: "slim",
    });
  });

  it("measures a slim from the start of the write to the end of the check", async () => {
    const clock = new FakeClock(5_000);
    const { program, simslim } = await startFakeSimslim({ clock });
    program.onWritten = () => clock.advance(1_500);

    const written = await simslim.write(lease);
    clock.advance(20_000);

    expect(await written.check()).toEqual({ durationMs: 21_500, kind: "slimmed" });
  });

  it("gives on and verify the same lists: the worker's and the lease's categories left on, the worker's services kept and those of the lease's needs, and leaves out a category it does not know", async () => {
    const { program, simslim } = await startFakeSimslim({
      settings: { except: ["store", "nope"], keep: ["com.apple.apsd"] },
    });

    const written = await simslim.write({ ...lease, except: ["siri"], needs: ["widgets"] });
    expect(await written.check()).toEqual({ durationMs: 0, kind: "slimmed" });
    await simslim.write({ ...lease, deviceSet: undefined });

    const lists = [
      "--except",
      "store,siri",
      "--keep",
      "com.apple.apsd,com.apple.chronod,com.apple.linkd,com.apple.liveactivitiesd,com.apple.navd",
    ];
    expect(program.simulatorCalls).toEqual([
      ["--set", "/Devices", "on", udid, "--no-boot", ...lists],
      ["--set", "/Devices", "verify", udid, "--json", ...lists],
      ["on", udid, "--no-boot", "--except", "store", "--keep", "com.apple.apsd"],
    ]);
  });

  it("warns of an exclude name it keeps on and of an except name it does not know, and of no other", async () => {
    const { simslim } = await startFakeSimslim({
      settings: {
        except: ["store", "nope"],
        exclude: [
          "com.apple.assistantd",
          "com.apple.storekitd",
          "com.apple.chronod",
          "com.example.unmanaged",
        ],
      },
    });

    expect(simslim.unavailable).toBeUndefined();
    expect(simslim.warnings).toEqual([
      {
        code: "slim-exclude-overruled",
        message: `ios.slim.exclude does not turn off com.apple.assistantd, com.apple.storekitd: simslim ${SIMSLIM_VERSION} keeps them on. Take them out of ios.slim.exclude.`,
      },
      {
        code: "slim-except-unknown",
        message: `ios.slim.except names nope, which simslim ${SIMSLIM_VERSION} does not know, so it is ignored. Its categories are ${SLIM_CATEGORY_NAMES.join(", ")}.`,
      },
    ]);
  });

  it("ends a write after 60 s and a check after 120 s, and judges the simulator without them", async () => {
    const clock = new FakeClock(0);
    const { program, simslim } = await startFakeSimslim({ clock });
    program.faults.on = "hangs";
    program.faults.verify = "hangs";

    const settled = async <T>(promise: Promise<T>): Promise<T> => {
      await advanceUntil(clock, promise, { stepMs: 1_000, withinMs: 200_000 });
      return promise;
    };
    const written = await settled(simslim.write(lease));
    expect(clock.now()).toBe(60_000);
    expect(program.running, "the write's process is ended at its limit").toBe(0);
    const verdict = await settled(written.check());

    expect(clock.now()).toBe(180_000);
    expect(program.running, "the check's process is ended at its limit").toBe(0);
    expect(verdict).toEqual({
      detail:
        "simslim could not write its settings: it did not answer `on` within 60 s; simslim could not check it: it did not answer `verify` within 120 s",
      kind: "full",
    });
  });

  it("sets the services it does not manage before simslim runs: exclude off, any other that is off back on, iOS's own entries kept", async () => {
    const filesystem = new MemoryFilesystem();
    const { program, simslim } = await startFakeSimslim({
      filesystem,
      settings: { exclude: ["com.example.off"] },
    });
    await program.setServices(udid, {
      "com.apple.ios-on": false,
      "com.example.dropped": true,
    });

    expect(await (await simslim.write(lease)).check()).toMatchObject({ kind: "slimmed" });

    const services = await program.services(udid);
    expect(Object.fromEntries([...services].slice(0, 3))).toEqual({
      "com.apple.ios-on": false,
      "com.example.dropped": false,
      "com.example.off": true,
    });
    expect(services.get("com.apple.chronod")).toBe(true);
  });

  it("makes the settings file readable by all, in a folder only the user opens, as CoreSimulator does", async () => {
    const filesystem = new RecordingFilesystem();
    const { program, simslim } = await startFakeSimslim({
      filesystem,
      settings: { exclude: ["com.example.off"] },
    });
    program.faults.on = "no-op";

    await simslim.write(lease);

    expect(filesystem.modes).toEqual({
      [settingsFile.replace(/\/[^/]+$/, "")]: 0o700,
      [settingsFile]: 0o644,
    });
  });

  it("still runs simslim when the exclude names could not be written, and does not call the simulator proven", async () => {
    const filesystem = new MemoryFilesystem();
    const { program, simslim } = await startFakeSimslim({
      filesystem,
      settings: { exclude: ["com.example.off"] },
    });
    await filesystem.mkdirp(settingsFile.replace(/\/[^/]+$/, ""));
    await filesystem.writeFileAtomic(settingsFile, "not a property list");
    program.faults.on = "no-op";
    program.faults.verify = {
      code: 0,
      stderr: "",
      stdout: JSON.stringify({ udid, ok: true }),
    };

    expect(await (await simslim.write(lease)).check()).toEqual({
      detail:
        "could not write the services of ios.slim.exclude: the existing file is not a property list dictionary",
      kind: "slim",
    });
    expect(program.simulatorCalls.map((args) => args[2])).toEqual(["on", "verify"]);

    program.faults.verify = "not-executable";
    expect(await (await simslim.write(lease)).check(), "nor slim, unchecked").toMatchObject({
      kind: "full",
    });
  });
});
