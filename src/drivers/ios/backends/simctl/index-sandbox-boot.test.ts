import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DriverCrashError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { FakeProcessTable, NodeProcessTable } from "../../../../ports/supervision/index.js";
import {
  baseProfile,
  bootScript,
  catalogListed,
  checkCall,
  compileValues,
  deviceFolder,
  done,
  jail,
  jailDirectory,
  jailFolder,
  launchdProgram,
  lsofCalls,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  simlockHome,
  startSandboxed,
  udid,
  xcodeContents,
} from "../../test-jail.js";
import {
  listFixture,
  listInvocation,
  logsRoot,
  copyCreate,
  plantLanguageSettings,
  plantSeedClone,
  spec,
  throwawaySeedSteps,
  throwawayUdid,
} from "../../test-index.js";
import { deviceRoot, driverData, simctl } from "../../test-slim.js";

const copyUdid = "00000000-0000-0000-0000-000000000002";
const prepareFull = { mode: "full", purpose: "prepare" } as const;

/** why: the real table over a `ps` whose first read takes `firstMs` and every later one `laterMs`; a read past its limit ends as the runner ends it. */
function tableReadIn(firstMs: number, laterMs: number): NodeProcessTable {
  let takesMs = firstMs;
  const processRunner: Pick<ProcessRunner, "run"> = {
    run: async (_command, _args, { timeoutMs }) => {
      const timedOut = takesMs > timeoutMs;
      takesMs = laterMs;
      return timedOut
        ? { code: null, endedBy: "timeout", stderr: "", stdout: "" }
        : done(
            `500 1 0:01.00 ${launchdProgram} ${deviceFolder}/data\n501 500 0:00.10 /System/backboardd\n`,
          );
    },
  };
  return new NodeProcessTable({
    platform: "darwin",
    processRunner: processRunner as ProcessRunner,
  });
}

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's lease boot (ADR 0103 section 1)",
  () => {
    it("prepare: writes the simulator's profile, compiles it, empties its grants, boots with the jail's two keys and checks the root launchd_sim and its processes", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const seenAtBoot: Record<string, boolean> = {};
      const runner = new ScriptedProcessRunner([
        ...platformCalls(),
        { match: simctl("rename", udid, driverData.name) },
        catalogListed(),
        {
          match: { command: "xcode-select", args: ["-p"] },
          result: done(`${xcodeContents}/Developer\n`),
        },
        {
          match: {
            command: join(jailDirectory, "simlock-jail"),
            args: [
              "compile",
              join(jailFolder, "profile.sb"),
              join(jailFolder, "profile"),
              ...compileValues(),
            ],
          },
        },
        {
          match: simctl("boot", udid),
          onSpawn: async () => {
            seenAtBoot["profile.sb"] = await filesystem.exists(join(jailFolder, "profile.sb"));
            seenAtBoot["grants"] = (await filesystem.readFile(join(jailFolder, "grants"))) === "";
            seenAtBoot["token"] =
              (await filesystem.readFile(join(jailFolder, "token"))) === "device";
            seenAtBoot["staging"] = await filesystem.exists(join(jailFolder, "staging"));
          },
        },
        { match: simctl("bootstatus", udid, "-b") },
        { match: simctl("listapps", udid) },
        lsofCalls(500),
        checkCall(),
      ]);
      await filesystem.mkdirp(jailFolder);
      await filesystem.writeFileAtomic(join(jailFolder, "ack"), "7");
      await filesystem.writeFileAtomic(join(jailFolder, "grants"), "1 grant x y\n");
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);

      const profile = await filesystem.readFile(join(jailFolder, "profile.sb"));
      expect(profile.startsWith(baseProfile)).toBe(true);
      expect(profile).toContain('(allow network-outbound (remote tcp "localhost:8081"))');
      expect(profile).toContain(
        `(deny network-outbound (require-all (remote tcp "localhost:3000") (require-not (extension "com.simlock.loopback.${udid}.3000"))))`,
      );
      expect(seenAtBoot).toEqual({ "profile.sb": true, grants: true, token: true, staging: true });
      expect(await filesystem.exists(join(jailFolder, "ack"))).toBe(false);
      const env = (verb: string) =>
        runner.calls.find((call) => call.args.includes(verb) && call.command === "xcrun")?.options
          .env;
      expect(env("boot")).toEqual({
        ...jail.baseEnvironment,
        SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: join(jailDirectory, "libsimlock-jail.dylib"),
        SIMCTL_CHILD_SIMLOCK_JAIL_DIR: join(simlockHome, "jail"),
      });
      expect(env("bootstatus")).toBeUndefined();
      expect(driver.jailRootPid(udid)).toBe(500);
    });

    it("prepare: a staging path the tenant replaced with a link is made a plain folder again before the profile names it", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      await filesystem.mkdirp("/worker-secret");
      filesystem.defineSymlink(join(jailFolder, "staging"), "/worker-secret");
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner(bootScript());
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);

      expect((await filesystem.lstat(join(jailFolder, "staging"))).kind).toBe("directory");
      const compile = runner.calls.find((call) => call.args.includes("compile"));
      expect(compile?.args).toContain(`STAGING=${join(jailFolder, "staging")}`);
    });

    it("prepare: a link the tenant plants at staging after the folder is made does not move the profile's staging path", async () => {
      class LinkingFilesystem extends MemoryFilesystem {
        override async mkdirp(path: string, options?: { readonly mode?: number }): Promise<void> {
          await super.mkdirp(path, options);
          if (path === join(jailFolder, "staging")) {
            await this.rm(path);
            this.defineSymlink(path, "/worker-secret");
          }
        }
      }
      const filesystem = new LinkingFilesystem();
      await plantBootFiles(filesystem);
      await filesystem.mkdirp("/worker-secret");
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner(bootScript());
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);

      const compile = runner.calls.find((call) => call.args.includes("compile"));
      expect(compile?.args).toContain(`STAGING=${join(jailFolder, "staging")}`);
      expect(compile?.args).not.toContain("STAGING=/worker-secret");
    });

    it.each([
      ["recover", { mode: "full", purpose: "recover" }, [8081, 3000], false],
      ["prepare with no reversePorts", prepareFull, [], true],
    ] as const)(
      "%s: the boot carries the jail's two keys, and the profile has one port pair per listed port",
      async (_case, options, reversePorts, renames) => {
        const filesystem = new MemoryFilesystem();
        await plantBootFiles(filesystem);
        const table = new FakeProcessTable();
        plantProcesses(table);
        const runner = new ScriptedProcessRunner(bootScript({ renames }));
        const driver = await startSandboxed(
          runner,
          { config: { sandbox: { enabled: true, reversePorts } }, processTable: table },
          filesystem,
        );

        await driver.makeReady({ address: udid, deviceId: udid, driverData }, options);

        const profile = await filesystem.readFile(join(jailFolder, "profile.sb"));
        expect(profile.split("\n").filter((line) => line.includes("localhost:"))).toHaveLength(
          reversePorts.length * 2,
        );
        const boot = runner.calls.find((call) => call.args.includes("boot"));
        expect(boot?.options.env).toEqual({
          ...jail.baseEnvironment,
          SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: join(jailDirectory, "libsimlock-jail.dylib"),
          SIMCTL_CHILD_SIMLOCK_JAIL_DIR: join(simlockHome, "jail"),
        });
        expect(runner.calls.some((call) => call.args.includes("rename"))).toBe(renames);
      },
    );

    const notSandboxed = "the sandbox did not take on";
    const shutdown = simctl("shutdown", udid).args;

    it.each([
      [
        "check exits 1",
        { check: { code: 1, stderr: "simlock-jail: not sandboxed: 501\n" } },
        `${notSandboxed} ${udid}: simlock-jail: not sandboxed: 501`,
        true,
        true,
      ],
      [
        "the root is gone by the check",
        { check: { code: 1, stderr: "simlock-jail: no process 500\n" } },
        `${notSandboxed} ${udid}: simlock-jail: no process 500`,
        true,
        true,
      ],
      [
        "no launchd_sim in the process table",
        { lsof: "none", table: [] },
        `${notSandboxed} ${udid}: no launchd_sim found`,
        true,
        true,
      ],
      [
        "a launchd_sim whose program is another file",
        { lsof: { ...done("p500\nftxt\nn/tmp/launchd_sim\n") }, check: { code: 0 } },
        `${notSandboxed} ${udid}: no launchd_sim found`,
        true,
        true,
      ],
      [
        "lsof fails for the candidate",
        { lsof: done("", 1, "lsof: bad") },
        `${notSandboxed} ${udid}: no launchd_sim found`,
        true,
        true,
      ],
      [
        "simlock-jail past 10 s",
        { check: { hangs: true } },
        `${notSandboxed} ${udid}: simlock-jail did not answer in 10 s`,
        true,
        true,
      ],
      [
        "compile exits 65",
        { compile: done("", 65, "profile.sb:3: syntax error\nmore\n") },
        `could not compile the sandbox for ${udid}: profile.sb:3: syntax error`,
        false,
        false,
      ],
    ] as const)(
      "prepare, %s: the boot fails with its message, a simulator the sandbox did not take is shut down, and a failed compile boots nothing",
      async (_case, stages, message, booted, shutDown) => {
        const filesystem = new MemoryFilesystem();
        await plantBootFiles(filesystem);
        const table = new FakeProcessTable();
        plantProcesses(table);
        if ("table" in stages) table.set(stages.table);
        const clock = new FakeClock();
        const runner = new ScriptedProcessRunner(bootScript(stages as never));
        const driver = await startSandboxed(runner, { clock, processTable: table }, filesystem);

        const ready = driver
          .makeReady({ address: udid, deviceId: udid, driverData }, prepareFull)
          .catch((error: unknown) => error);
        if (_case === "simlock-jail past 10 s") {
          for (let tick = 0; tick < 200; tick += 1) await Promise.resolve();
          clock.advance(10_000);
        }
        const error = await ready;

        expect(error).toBeInstanceOf(DriverCrashError);
        expect((error as Error).message).toBe(message);
        const argv = runner.calls.map((call) => call.args);
        expect(driver.jailRootPid(udid), "a boot that failed is never recorded").toBeUndefined();
        expect(argv.some((args) => args.includes("boot"))).toBe(booted);
        expect(argv.some((args) => args.join(" ") === shutdown.join(" "))).toBe(shutDown);
      },
    );

    // why: 129 s is the longest read measured on a real Mac, beside one booting simulator, and the next one took 70 ms; under load alone a read took 15.2 s (#2925).
    it.each([
      ["a held read of 129 s, then a fast one", 129_000, 70],
      ["reads of 15.2 s", 15_200, 15_200],
    ])("slow process-table reads do not fail the boot: %s", async (_case, firstMs, laterMs) => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const runner = new ScriptedProcessRunner(bootScript());
      const processTable = tableReadIn(firstMs, laterMs);
      const driver = await startSandboxed(runner, { processTable }, filesystem);

      await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);

      expect(driver.jailRootPid(udid)).toBe(500);
    });

    it("a process table that is never read fails the boot: the simulator is shut down and never recorded as sandboxed", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const runner = new ScriptedProcessRunner([
        ...bootScript({ lsof: "none" }),
        { match: simctl("shutdown", udid) },
      ]);
      const processTable = tableReadIn(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
      const driver = await startSandboxed(runner, { processTable }, filesystem);

      await expect(
        driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull),
      ).rejects.toThrow("could not read the process table: timeout");

      expect(driver.jailRootPid(udid)).toBeUndefined();
      expect(runner.calls.at(-1)?.args).toEqual(shutdown);
    });

    it("a recover boot that fails the check shuts the simulator down and rethrows the error for the health monitor to retry", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner(
        bootScript({
          check: { code: 1, stderr: "simlock-jail: not sandboxed: 501\n" },
          renames: false,
        }),
      );
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      const error = await driver
        .makeReady(
          { address: udid, deviceId: udid, driverData },
          { mode: "full", purpose: "recover" },
        )
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DriverCrashError);
      expect((error as Error).message).toBe(
        `${notSandboxed} ${udid}: simlock-jail: not sandboxed: 501`,
      );
      expect(runner.calls.map((call) => call.args.join(" "))).toContain(shutdown.join(" "));
    });

    it("without ios.sandbox.enabled, a prepare boot and listManaged run only today's simctl calls, with no jail key, no compile and no check", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner([
        { match: simctl("rename", udid, driverData.name) },
        { match: simctl("boot", udid) },
        { match: simctl("bootstatus", udid, "-b") },
        { match: simctl("listapps", udid) },
        {
          match: simctl("list", "-j", "devices"),
          result: done(
            JSON.stringify({
              devices: { [driverData.runtimeId]: [{ name: "one", state: "Booted", udid }] },
            }),
          ),
        },
      ]);
      const driver = await startSandboxed(
        runner,
        { config: { sandbox: { enabled: false, reversePorts: [8081] } }, processTable: table },
        filesystem,
      );

      await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);
      const reality = await driver.listManaged();

      expect(runner.calls.map((call) => call.command)).toEqual(Array(5).fill("xcrun"));
      expect(runner.calls.map((call) => call.options.env)).toEqual(Array(5).fill(undefined));
      expect(reality.devices.map((device) => device.sandboxed)).toEqual([undefined]);
      expect(await filesystem.exists(jailFolder)).toBe(false);
    });
  },
);

describe("a sandboxed worker's seed boots (ADR 0103 section 1)", () => {
  it("a seed's throwaway boots with no jail key, no compile and no check", async () => {
    const filesystem = new MemoryFilesystem();
    await plantBootFiles(filesystem);
    await filesystem.mkdirp(join(deviceRoot, throwawayUdid, "data"));
    await plantLanguageSettings(filesystem);
    await filesystem.mkdirp(join(deviceRoot, copyUdid, "data"));
    const [create, boot, bootstatus, listapps, shutdown, clone, remove] = throwawaySeedSteps();
    const runner = new ScriptedProcessRunner([
      ...platformCalls(),
      { match: listInvocation, result: done(listFixture) },
      create,
      boot,
      bootstatus,
      listapps,
      shutdown,
      { ...clone, onSpawn: () => void plantSeedClone(filesystem) },
      remove,
      {
        match: copyCreate(),
        result: done(`${copyUdid}\n`),
      },
    ]);
    const driver = await startSandboxed(runner, { logsRoot }, filesystem);

    await driver.provision(spec);

    const booted = runner.calls.filter((call) => call.args.includes("boot"));
    expect(booted).toHaveLength(1);
    expect(booted[0]?.options.env).toBeUndefined();
    expect(runner.calls.map((call) => call.command)).not.toContain(
      join(jailDirectory, "simlock-jail"),
    );
  });
});
