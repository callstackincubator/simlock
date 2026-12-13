import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { SerializedDecision } from "../core/domain/index.js";
import { Doctor, Registry, registryOwner } from "../core/index.js";
import { openMemoryState, testConfig } from "../core/testing.js";
import { IosSimctlDriver, iosDeviceDataTable } from "../drivers/ios/index.js";
import { memorySourceDatabase } from "../drivers/ios/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import type { ProcessResult, ProcessRunOptions } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";

const LOGS_ROOT = "/Logs/CoreSimulator";
const RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";
const DELETED = [
  "00000000-0000-0000-0000-000000000001",
  "00000000-0000-0000-0000-000000000002",
] as const;
const LIVE = "00000000-0000-0000-0000-000000000003";
const UNKNOWN = "00000000-0000-0000-0000-000000000004";

/** why: the driver asks `simctl` in an order this test does not own, so the answers go by verb and not by turn. */
class SimctlHolding extends ScriptedProcessRunner {
  constructor(private readonly udid: string) {
    super([]);
  }

  override spawn(command: string, args: readonly string[], options: ProcessRunOptions = {}) {
    const result = this.#answer(args);
    return new ScriptedProcessRunner([{ match: { args, command }, result }]).spawn(
      command,
      args,
      options,
    );
  }

  #answer(args: readonly string[]): ProcessResult {
    if (args.includes("list")) {
      const device = { name: "simlock-live", state: "Shutdown", udid: this.udid };
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ devices: { [RUNTIME]: [device] } }),
      };
    }
    if (args.at(-1) === this.udid) throw new Error(`simctl ${args.join(" ")} on a live simulator`);
    return { code: 148, stderr: `Invalid device: ${String(args.at(-1))}\n`, stdout: "" };
  }
}

async function workerWithLeftoverLogFolders() {
  const clock = new FakeClock(10_000);
  const eventBus = new EventBus(clock);
  const filesystem = new MemoryFilesystem();
  let next = 1;
  const idGenerator = { generate: () => `${next++}` };
  const registry = await Registry.load({
    clock,
    deviceData: new Map([["ios", iosDeviceDataTable]]),
    eventBus,
    idGenerator,
    state: await openMemoryState([registryOwner, iosDeviceDataTable]),
  });
  for (const udid of [...DELETED, LIVE]) {
    const device = await registry.registerDevice({
      driverData: { deviceTypeId: "type", name: `simlock-${udid}`, runtimeId: RUNTIME, udid },
      driverDeviceId: udid,
      provisionDuration: 0,
      spec: { model: "iPhone 16", osVersion: "26.5", physical: false, platform: "ios" },
    });
    if (udid !== LIVE) await registry.markDeviceMissing(device.id, "test");
  }
  const driver = await IosSimctlDriver.create({
    clock,
    database: await memorySourceDatabase(),
    driverConfig: {},
    filesystem,
    idGenerator,
    instanceId: "instance-1",
    logsRoot: LOGS_ROOT,
    processRunner: new SimctlHolding(LIVE),
    simlockHome: "/home/.simlock",
  });
  for (const udid of [...DELETED, LIVE, UNKNOWN]) {
    await filesystem.mkdirp(`${LOGS_ROOT}/${udid}`);
    await filesystem.writeFileAtomic(`${LOGS_ROOT}/${udid}/system.log`, "x");
  }
  const doctor = new Doctor({
    clock,
    config: testConfig(),
    decisions: new SerializedDecision(),
    drivers: [driver],
    eventBus,
    registry,
  });
  return { doctor, logFolders: async () => (await filesystem.readdir(LOGS_ROOT)).sort() };
}

describe("doctor over CoreSimulator log folders", () => {
  it("a purge of orphans, and not a fix, removes the log folders of simulators the registry holds as deleted, and keeps those of a live simulator and of one it never recorded", async () => {
    const { doctor, logFolders } = await workerWithLeftoverLogFolders();

    await doctor.reconcile({ fix: true });
    expect(await logFolders()).toEqual([...DELETED, LIVE, UNKNOWN]);

    await doctor.reconcile({ purgeOrphans: true });
    expect(await logFolders()).toEqual([LIVE, UNKNOWN]);
  });
});
