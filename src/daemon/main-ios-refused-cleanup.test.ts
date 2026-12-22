import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNED_ROOT_MARKER_FILE } from "../drivers/device-root/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { type ProcessHandle, type ProcessResult } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { hostFakes } from "../test-support/host-fakes.js";
import { start, stopDaemons } from "./test-main.js";
import { temporaryDirectories } from "./test-server.js";

afterEach(stopDaemons);
afterEach(() => {
  vi.unstubAllEnvs();
});

const INSTANCE_ID = "instance-of-the-refused-worker";
const ADMIN = {
  manageEventSubscription: () => undefined,
  principal: "admin",
  role: "admin",
  via: "socket",
} as const;

/** why: answers `simctl list` with one simulator in Simlock's own set and records every command, so a test sees what nuke asked of the set. */
class SimctlRunner extends ScriptedProcessRunner {
  readonly commands: string[] = [];

  constructor() {
    super([]);
  }

  override async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  override spawn(command: string, args: readonly string[]): ProcessHandle {
    this.commands.push([command, ...args].join(" "));
    const stdout = args.includes("list")
      ? JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
              { name: "simlock-left-behind", state: "Shutdown", udid: "LEFT-BEHIND-UDID" },
            ],
          },
        })
      : "";
    return new ScriptedProcessRunner([
      { match: { command, args: args }, result: { code: 0, stderr: "", stdout } },
    ]).spawn(command, args);
  }
}

describe("a worker whose iOS driver refused the device set", () => {
  it("deletes the simulators left in Simlock's own iOS set when nuke --platform ios --delete-devices runs", async () => {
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
      await filesystem.mkdirp(join(root, "00000000-0000-0000-0000-000000000001"));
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
      const runner = new SimctlRunner();
      const { daemon } = await start({
        ...hostFakes(),
        configOverrides: { drivers: { ios: { deviceSet: "default" } } },
        dataDirectory,
        drivers: undefined,
        filesystem,
        processRunner: runner,
        socketPath,
        workerLockPath: "/tmp/simlock-test/refused-cleanup.lock",
      });

      await daemon.dispatch("nuke.run", { deleteDevices: true, platform: "ios" }, ADMIN);

      expect(runner.commands.filter((command) => command.includes(" delete "))).toEqual([
        `xcrun simctl --set ${root} delete LEFT-BEHIND-UDID`,
      ]);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });
});
