import { iosDriverOver } from "../../test-driver.js";
import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { type ProcessRunner } from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";

import { memorySourceDatabase } from "../../testing.js";
import { driverData, instanceId } from "../../test-slim.js";

const prepareFull = { mode: "full", purpose: "prepare" } as const;

type Preferences = Record<string, Record<string, unknown>>;

/**
 * why: DeviceHub's preferences live in cfprefsd, so the driver may only change them by
 * exporting the domain, editing the export and importing it back; this fake keeps the domain
 * and the export apart so an edit that skips the import changes nothing.
 */
class FakeDeviceHubDomain {
  domain: Preferences = {};
  staged: Preferences = {};
  failing = "";
  // why: a daemon that cannot reach DeviceHub's sandbox container (#1822): export sees an empty domain and import exits 0 but writes nothing.
  containerBlocked = false;
  hold: Promise<void> | undefined;

  holdFirstImport(handle: { wait: () => Promise<unknown> }): void {
    const gate = this.hold;
    this.hold = undefined;
    if (gate === undefined) return;
    const wait = handle.wait.bind(handle);
    handle.wait = async () => {
      await gate;
      return await wait();
    };
  }

  warm = false;
  sawDelete: (() => void) | undefined;

  answer(
    command: string,
    args: readonly string[],
  ): { code: number; stderr: string; stdout: string } {
    const printed = command === "/usr/libexec/PlistBuddy" ? /^Print (.*)$/.exec(args[1]!) : null;
    return printed === null ? this.exit(command, args) : this.print(printed[1]!);
  }

  private exit(
    command: string,
    args: readonly string[],
  ): { code: number; stderr: string; stdout: string } {
    const warmBoot = this.warm && args[1] === "boot";
    if (warmBoot) this.warm = false;
    if (args[1] === "delete") this.sawDelete?.();
    const stderr = warmBoot ? "Unable to boot device in current state: Booted" : "failed";
    return { code: warmBoot || !this.succeeds(command, args) ? 1 : 0, stderr, stdout: "" };
  }

  // why: PlistBuddy's Print writes a boolean as true or false, and exits 1 on a key that does not exist.
  private print(path: string): { code: number; stderr: string; stdout: string } {
    const [, , udid = "", key = ""] = path.split(":");
    const value = this.staged[udid]?.[key];
    if (value === undefined) return { code: 1, stderr: "Does Not Exist", stdout: "" };
    return { code: 0, stderr: "", stdout: `${String(value)}\n` };
  }

  succeeds(command: string, args: readonly string[]): boolean {
    if (command === this.failing || (this.failing === "delete" && args[1] === "delete")) {
      return false;
    }
    if (command === "defaults") this.transfer(args[0]!);
    return command === "/usr/libexec/PlistBuddy" ? this.edit(args[1]!) : true;
  }

  private transfer(verb: string): void {
    if (this.containerBlocked) {
      if (verb === "export") this.staged = {};
      return;
    }
    if (verb === "export") this.staged = structuredClone(this.domain);
    if (verb === "import") this.domain = structuredClone(this.staged);
  }

  // why: PlistBuddy's Add fails on a key that exists, and its Set and Delete on one that does not.
  private edit(command: string): boolean {
    const [verb = "", path = "", value] = command.split(" ");
    const [, , udid = "", key] = path.split(":");
    const entry = this.staged[udid];
    if (verb === "Delete") return entry !== undefined && delete this.staged[udid];
    if (verb === "Set") return this.setKey(entry, key, value === "true");
    if (key === undefined) return this.addEntry(udid, entry);
    return entry !== undefined && this.setKey(entry, key, false, true);
  }

  private addEntry(udid: string, entry: Record<string, unknown> | undefined): boolean {
    if (udid === "" || entry !== undefined) return false;
    this.staged[udid] = {};
    return true;
  }

  private setKey(
    entry: Record<string, unknown> | undefined,
    key: string | undefined,
    value: boolean,
    adding = false,
  ): boolean {
    if (entry === undefined || key === undefined) return false;
    if (!adding && entry[key] === undefined) return false;
    entry[key] = value;
    return true;
  }
}

describe("iOS simulators DeviceHub clipboard", () => {
  it("under deviceSet default the driver turns DeviceHub's pasteboard sync off for a simulator before every boot and removes that entry when it destroys it", async () => {
    const udid = driverData.udid;
    const calls: string[][] = [];
    const hub = new FakeDeviceHubDomain();
    hub.domain = {
      [udid]: { pasteboardSyncEnabled: true, windowScale: 75 },
      other: { pasteboardSyncEnabled: true, windowScale: 50 },
    };
    const warnings: string[] = [];
    // why: a worker without `ios.sandbox` boots with no `SIMCTL_CHILD_` key on any path (ADR 0103 B4), so each `simctl boot` here records the environment it was given.
    const bootEnvironments: (NodeJS.ProcessEnv | undefined)[] = [];
    const answersEveryCall: ProcessRunner = {
      run: () => Promise.reject(new Error("the driver runs commands through spawn")),
      spawn(command, args, options) {
        calls.push([command, ...args]);
        if (args[1] === "boot") bootEnvironments.push(options?.env);
        const handle = new ScriptedProcessRunner([
          { match: { args: [...args], command }, result: hub.answer(command, args) },
        ]).spawn(command, args, options);
        if (command === "defaults" && args[0] === "import") hub.holdFirstImport(handle);
        return handle;
      },
      spawnStreaming: () => {
        throw new Error("the driver streams nothing here");
      },
    };
    const driver = await iosDriverOver({
      database: await memorySourceDatabase(),
      clock: new FakeClock(),
      coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
      driverConfig: { deviceSet: "default" },
      filesystem: new MemoryFilesystem(),
      idGenerator: { generate: () => "device-1" },
      instanceId,
      processRunner: answersEveryCall,
      simlockHome: "/home/.simlock",
      logger: {
        debug: () => undefined,
        warn: (message: string) => warnings.push(message),
      } as never,
    });
    const device = { address: udid, deviceId: udid, driverData };
    const staged = (command: string) => [
      "/usr/libexec/PlistBuddy",
      "-c",
      command,
      expect.any(String),
    ];
    const exportDomain = ["defaults", "export", "com.apple.dt.Devices", expect.any(String)];
    const importDomain = ["defaults", "import", "com.apple.dt.Devices", expect.any(String)];

    const rename = ["xcrun", "simctl", "rename", udid, driverData.name];
    const syncOffThenBoot = [
      exportDomain,
      staged(`Set :DevicePreferences:${udid}:pasteboardSyncEnabled false`),
      importDomain,
      exportDomain,
      staged(`Print :DevicePreferences:${udid}:pasteboardSyncEnabled`),
      ["xcrun", "simctl", "boot", udid],
      ["xcrun", "simctl", "bootstatus", udid, "-b"],
      ["xcrun", "simctl", "listapps", udid],
    ];

    await driver.makeReady(device, prepareFull);
    expect(hub.domain).toEqual({
      [udid]: { pasteboardSyncEnabled: false, windowScale: 75 },
      other: { pasteboardSyncEnabled: true, windowScale: 50 },
    });
    expect(bootEnvironments, "the prepare boot carries no jail key").toEqual([undefined]);
    await driver.makeReady(device, { mode: "full", purpose: "recover" });
    expect(bootEnvironments, "the recovery boot carries no jail key").toEqual([
      undefined,
      undefined,
    ]);
    await driver.destroy(device);
    expect(hub.domain).toEqual({ other: { pasteboardSyncEnabled: true, windowScale: 50 } });

    expect(calls).toEqual([
      rename,
      ...syncOffThenBoot,
      ...syncOffThenBoot,
      ["xcrun", "simctl", "shutdown", udid],
      ["xcrun", "simctl", "delete", udid],
      exportDomain,
      staged(`Delete :DevicePreferences:${udid}`),
      importDomain,
    ]);

    hub.domain = { [udid]: { windowScale: 75 } };
    calls.length = 0;
    await expect(driver.makeReady(device, prepareFull)).resolves.toBeDefined();
    expect(hub.domain[udid]).toEqual({ pasteboardSyncEnabled: false, windowScale: 75 });
    expect(calls).toContainEqual(
      staged(`Add :DevicePreferences:${udid}:pasteboardSyncEnabled bool false`),
    );

    let releaseWrite!: () => void;
    hub.hold = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const deleted = new Promise<void>((resolve) => {
      hub.sawDelete = resolve;
    });
    calls.length = 0;
    const preparing = driver.makeReady(device, prepareFull);
    await vi.waitFor(() => expect(calls.some((call) => call[1] === "import")).toBe(true));
    const destroying = driver.destroy(device);
    await deleted;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls.some((call) => call[2] === `Delete :DevicePreferences:${udid}`)).toBe(false);
    releaseWrite();
    await Promise.all([preparing, destroying]);
    expect(hub.domain[udid]).toBeUndefined();
    hub.sawDelete = undefined;

    hub.domain = { [udid]: { pasteboardSyncEnabled: true, windowScale: 75 } };

    calls.length = 0;
    hub.failing = "";
    hub.warm = true;
    bootEnvironments.length = 0;
    await driver.makeReady(device, prepareFull);
    expect(bootEnvironments, "a simulator already booted is booted once, with no jail key").toEqual(
      [undefined],
    );
    expect(
      calls,
      "prepare of a booted simulator: the write, one boot, no shutdown, no rename to the name it has",
    ).toEqual(syncOffThenBoot);

    calls.length = 0;
    hub.warm = true;
    await driver.makeReady(device, { mode: "full", purpose: "recover" });
    expect(calls, "recover of a booted simulator: the same, with no rename").toEqual(
      syncOffThenBoot,
    );

    calls.length = 0;
    hub.failing = "defaults";
    await expect(driver.destroy(device)).resolves.toBeUndefined();
    expect(warnings).toContain(
      `could not remove DeviceHub preference for ${udid}: preference deletion failed`,
    );

    calls.length = 0;
    hub.failing = "delete";
    await expect(driver.destroy(device)).rejects.toThrow();
    expect(calls.some((call) => call[0] === "defaults")).toBe(false);
  });
});

describe("iOS simulators DeviceHub clipboard sync left on", () => {
  it.each([
    { name: "the import writes nothing and exits 0", containerBlocked: true, failing: "" },
    { name: "every defaults call fails", containerBlocked: false, failing: "defaults" },
  ])(
    "under deviceSet default, when $name, preparation and recovery boots go on, each logs a warning, and advisories() warns devicehub-clipboard-sync until a boot keeps the pasteboard sync off",
    async ({ containerBlocked, failing }) => {
      // why: cfprefsd can refuse writes to DeviceHub's domain.
      const udid = driverData.udid;
      const calls: string[][] = [];
      const warnings: string[] = [];
      const hub = new FakeDeviceHubDomain();
      hub.domain = { [udid]: { pasteboardSyncEnabled: true } };
      const spawn: ProcessRunner["spawn"] = (command, args, options) => {
        calls.push([command, ...args]);
        const result =
          command === "/usr/bin/pgrep"
            ? { code: 1, stderr: "", stdout: "" }
            : hub.answer(command, args);
        return new ScriptedProcessRunner([{ match: { args: [...args], command }, result }]).spawn(
          command,
          args,
          options,
        );
      };
      const driver = await iosDriverOver({
        database: await memorySourceDatabase(),
        clock: new FakeClock(),
        coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
        driverConfig: { deviceSet: "default" },
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        processRunner: {
          run: (command, args, options) => spawn(command, args, options).wait(),
          spawn,
          spawnStreaming: () => {
            throw new Error("the driver streams nothing here");
          },
        },
        simlockHome: "/home/.simlock",
        logger: {
          debug: () => undefined,
          warn: (message: string) => warnings.push(message),
        } as never,
      });
      const device = { address: udid, deviceId: udid, driverData };
      const hubWarnings = () => warnings.filter((message) => message.includes("DeviceHub"));
      await expect(driver.advisories()).resolves.toEqual([]);

      hub.containerBlocked = containerBlocked;
      hub.failing = failing;
      const boots: { purpose: string; outcome: string; boots: string[][] }[] = [];
      for (const purpose of ["prepare", "recover"] as const) {
        calls.length = 0;
        const outcome = await driver.makeReady(device, { mode: "full", purpose }).then(
          () => "ready",
          (error: unknown) => (error as Error).message,
        );
        const booted = calls.filter((call) => call[1] === "simctl" && call[2] === "boot");
        boots.push({ purpose, outcome, boots: booted });
      }
      const warning = `could not disable DeviceHub clipboard sync for ${udid}; the boot goes on, and the Mac clipboard may sync with this simulator`;
      expect({ boots, warnings: hubWarnings(), advisories: await driver.advisories() }).toEqual({
        boots: [
          { purpose: "prepare", outcome: "ready", boots: [["xcrun", "simctl", "boot", udid]] },
          { purpose: "recover", outcome: "ready", boots: [["xcrun", "simctl", "boot", udid]] },
        ],
        warnings: [warning, warning],
        advisories: [
          {
            code: "devicehub-clipboard-sync",
            message:
              "The daemon could not turn DeviceHub's clipboard sync off, so the Mac clipboard may sync with iOS simulators; drivers.ios.deviceSet \"simlock\" does not need DeviceHub's preferences.",
          },
        ],
      });

      hub.containerBlocked = false;
      hub.failing = "";
      await driver.makeReady(device, prepareFull);
      expect(hub.domain[udid]).toEqual({ pasteboardSyncEnabled: false });
      await expect(driver.advisories()).resolves.toEqual([]);
      expect(hubWarnings()).toEqual([warning, warning]);
    },
  );
});

describe("iOS simulators Simulator.app clipboard advisory", () => {
  it("under deviceSet default, advisories() warns while Simulator.app is running and says nothing once it has quit; under simlock it never warns", async () => {
    // why: Simulator.app syncs the Mac clipboard into every simulator it attaches to, whatever DeviceHub's pasteboardSyncEnabled says (#1580).
    let simulatorPids = "75224\n";
    const answer = (command: string, args: readonly string[]) => {
      const pgrepsSimulator = command === "/usr/bin/pgrep" && args.join(" ") === "-x Simulator";
      if (!pgrepsSimulator) return { code: 1, stderr: `unexpected ${command}`, stdout: "" };
      return { code: simulatorPids === "" ? 1 : 0, stderr: "", stdout: simulatorPids };
    };
    const spawn: ProcessRunner["spawn"] = (command, args, options) =>
      new ScriptedProcessRunner([
        { match: { args: [...args], command }, result: answer(command, args) },
      ]).spawn(command, args, options);
    const create = async (driverConfig: Readonly<Record<string, string>>) =>
      iosDriverOver({
        database: await memorySourceDatabase(),
        clock: new FakeClock(),
        coreSimulatorRoot: "/Users/u/Library/Developer/CoreSimulator",
        driverConfig,
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        processRunner: {
          run: (command, args, options) => spawn(command, args, options).wait(),
          spawn,
          spawnStreaming: () => {
            throw new Error("the driver streams nothing here");
          },
        },
        simlockHome: "/home/.simlock",
      });
    const driver = await create({ deviceSet: "default" });

    await expect(driver.advisories()).resolves.toEqual([
      {
        code: "simulator-app-clipboard-sync",
        message: expect.stringContaining("Simulator.app"),
      },
    ]);

    simulatorPids = "";
    await expect(driver.advisories()).resolves.toEqual([]);

    simulatorPids = "75224\n";
    const owned = await create({ deviceRoot: "/home/.simlock/devices/ios" });
    await expect(owned.advisories()).resolves.toEqual([]);
  });
});
