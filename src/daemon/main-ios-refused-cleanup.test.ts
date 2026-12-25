import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNED_ROOT_MARKER_FILE } from "../drivers/device-root/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { type ProcessHandle, type ProcessResult } from "../ports/process/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import { plantReadySeed } from "../drivers/ios/testing.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { start, stopDaemons } from "./test-main.js";
import { temporaryDirectories } from "./test-server.js";

afterEach(stopDaemons);
afterEach(() => {
  vi.unstubAllEnvs();
});

const INSTANCE_ID = "instance-of-the-refused-worker";
const LEFTOVER = "00000000-0000-0000-0000-000000000001";
const XCODE_DEVICE = "00000000-0000-0000-0000-000000000002";
const DELETED_THROWAWAY = "00000000-0000-0000-0000-000000000003";
const UNMARKED_DEVICE = "00000000-0000-0000-0000-000000000004";
const XCODE_SET = join(homedir(), "Library", "Developer", "CoreSimulator", "Devices");
const ADMIN = {
  manageEventSubscription: () => undefined,
  principal: "admin",
  role: "admin",
  via: "socket",
} as const;

/** why: fake simctl tracks listed simulators and removes the matching folder on delete so discovery sees the new state on restart. */
class SimctlRunner extends ScriptedProcessRunner {
  readonly commands: string[] = [];

  constructor(
    private readonly filesystem: MemoryFilesystem,
    private readonly root: string,
  ) {
    super([]);
  }

  override async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  override spawn(command: string, args: readonly string[]): ProcessHandle {
    this.commands.push([command, ...args].join(" "));
    const set = args[1] === "--set" ? args[2] : XCODE_SET;
    const listed =
      set === XCODE_SET ? [XCODE_DEVICE, UNMARKED_DEVICE] : set === this.root ? [LEFTOVER] : [];
    const remaining = listed.filter(
      (udid) => !this.commands.some((call) => call.endsWith(` delete ${udid}`)),
    );
    const stdout = args.includes("devicetypes")
      ? readFileSync(
          new URL("../drivers/ios/backends/simctl/fixtures/simctl-list.json", import.meta.url),
          "utf8",
        )
      : args.includes("devices")
        ? JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-26-5": remaining.map((udid) => ({
                name: `sim-${udid}`,
                state: "Shutdown",
                udid,
              })),
            },
          })
        : "";
    const handle = new ScriptedProcessRunner([
      { match: { command, args: args }, result: { code: 0, stderr: "", stdout } },
    ]).spawn(command, args);
    const wait = async () => {
      if (set !== undefined && args.includes("delete")) {
        const udid = args.at(-1);
        if (udid !== undefined) await this.filesystem.rm(join(set, udid));
      }
      return handle.wait();
    };
    return {
      pid: handle.pid,
      stdout: handle.stdout,
      stderr: handle.stderr,
      kill: (signal) => handle.kill(signal),
      unref: () => handle.unref(),
      wait,
    };
  }
}

describe("a worker whose iOS driver refused the device set", () => {
  it("says in component list --available why iOS can install nothing, deletes the simulators left in Simlock's own iOS set with nuke even when Xcode’s set also has a marked simulator, then starts iOS in Xcode’s set", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "simlock-refused-cleanup-"));
    temporaryDirectories.push(dataDirectory);
    // why: the endpoint is chosen for the real host before `process.platform` is faked, since a Windows host can listen on a pipe only.
    const socketPath = resolveDaemonSocketPath(dataDirectory);
    // why: discovery reads `process.platform`, and the refusal under test happens only on macOS.
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    try {
      const root = join(dataDirectory, "devices", "ios");
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(join(root, LEFTOVER));
      const xcodeDevice = join(XCODE_SET, XCODE_DEVICE);
      await filesystem.mkdirp(xcodeDevice);
      await filesystem.writeFileAtomic(
        join(xcodeDevice, "simlock-mark.json"),
        JSON.stringify({ instanceId: INSTANCE_ID, token: "mark", udid: XCODE_DEVICE }),
      );
      await filesystem.writeFileAtomic(
        join(root, OWNED_ROOT_MARKER_FILE),
        JSON.stringify({
          instanceId: INSTANCE_ID,
          owner: "simlock",
          platform: "ios",
          schemaVersion: 1,
        }),
      );
      await filesystem.writeFileAtomic(
        join(dataDirectory, "instance.json"),
        JSON.stringify({ instanceId: INSTANCE_ID }),
      );
      const runner = new SimctlRunner(filesystem, root);
      const options = {
        ...hostFakes(),
        configOverrides: { drivers: { ios: { deviceSet: "default" } } },
        dataDirectory,
        drivers: undefined,
        filesystem,
        processRunner: runner,
        socketPath,
        workerLockPath: "/tmp/simlock-test/refused-cleanup.lock",
      } as const;
      const { daemon } = await start(options);

      expect(await daemon.dispatch("catalog.get", { platform: "ios" }, ADMIN)).toMatchObject({
        platforms: [],
      });
      expect(await daemon.dispatch("component.available", {}, ADMIN)).toMatchObject({
        platforms: expect.arrayContaining([
          expect.objectContaining({
            platform: "ios",
            unavailable: {
              code: "failed",
              reason: expect.stringContaining("Refusing the ios device set"),
            },
          }),
        ]),
      });
      await daemon.dispatch("nuke.run", { deleteDevices: true, platform: "ios" }, ADMIN);

      expect(runner.commands.filter((command) => command.includes(" delete "))).toEqual([
        `xcrun simctl --set ${root} delete ${LEFTOVER}`,
      ]);
      expect(await filesystem.exists(xcodeDevice)).toBe(true);
      await daemon.stop("test");
      const { daemon: restarted } = await start(options);
      expect(await restarted.dispatch("catalog.get", { platform: "ios" }, ADMIN)).toMatchObject({
        platforms: expect.arrayContaining([expect.objectContaining({ platform: "ios" })]),
      });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });

  it("with nuke under deviceSet simlock, deletes only the marked Xcode simulator and the seed whose throwaway is gone, drops the seed record and starts iOS", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "simlock-refused-cleanup-"));
    temporaryDirectories.push(dataDirectory);
    const socketPath = resolveDaemonSocketPath(dataDirectory);
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    try {
      const sources = join(dataDirectory, "devices", "ios-sources");
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(join(sources, LEFTOVER));
      await filesystem.writeFileAtomic(
        join(sources, OWNED_ROOT_MARKER_FILE),
        JSON.stringify({
          instanceId: INSTANCE_ID,
          owner: "simlock",
          platform: "ios",
          schemaVersion: 1,
        }),
      );
      await filesystem.writeFileAtomic(
        join(dataDirectory, "instance.json"),
        JSON.stringify({ instanceId: INSTANCE_ID }),
      );
      const runner = new SimctlRunner(filesystem, sources);
      const options = {
        ...hostFakes(),
        dataDirectory,
        drivers: undefined,
        filesystem,
        processRunner: runner,
        socketPath,
        workerLockPath: "/tmp/simlock-test/refused-cleanup-seed.lock",
      } as const;
      // why: the first start creates state.db's tables, so the row can be written as a make under default leaves it.
      await (await start(options)).daemon.stop("test");
      const database = await new NodeSqliteOpener().open(join(dataDirectory, "state.db"), {
        readOnly: false,
      });
      plantReadySeed(database, {
        deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
        setPath: sources,
        throwawayUdid: DELETED_THROWAWAY,
        udid: LEFTOVER,
      });
      database.close();
      const xcodeDevice = join(XCODE_SET, XCODE_DEVICE);
      const unmarkedDevice = join(XCODE_SET, UNMARKED_DEVICE);
      await filesystem.mkdirp(xcodeDevice);
      await filesystem.mkdirp(unmarkedDevice);
      await filesystem.writeFileAtomic(
        join(xcodeDevice, "simlock-mark.json"),
        JSON.stringify({ instanceId: INSTANCE_ID, token: "mark", udid: XCODE_DEVICE }),
      );
      const { daemon } = await start(options);

      expect(await daemon.dispatch("catalog.get", { platform: "ios" }, ADMIN)).toMatchObject({
        platforms: [],
      });
      expect(
        await daemon.dispatch("nuke.run", { deleteDevices: true, platform: "ios" }, ADMIN),
      ).toMatchObject({
        deletedSeeds: [expect.stringContaining(LEFTOVER)],
      });
      expect(runner.commands.filter((command) => command.includes(" delete "))).toEqual([
        `xcrun simctl delete ${XCODE_DEVICE}`,
        `xcrun simctl --set ${sources} delete ${LEFTOVER}`,
      ]);
      expect(await filesystem.exists(xcodeDevice)).toBe(false);
      expect(await filesystem.exists(unmarkedDevice)).toBe(true);

      await daemon.stop("test");
      const after = await new NodeSqliteOpener().open(join(dataDirectory, "state.db"), {
        readOnly: true,
      });
      expect(after.prepare("SELECT source_id FROM ios_source_data").all()).toEqual([]);
      after.close();
      const { daemon: restarted } = await start(options);
      expect(await restarted.dispatch("catalog.get", { platform: "ios" }, ADMIN)).toMatchObject({
        platforms: expect.arrayContaining([expect.objectContaining({ platform: "ios" })]),
      });
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });
});
