import { describe, expect, it } from "vitest";

import { IosSimctlDriver } from "../drivers/ios/index.js";
import { memorySourceDatabase } from "../drivers/ios/testing.js";
import { recorded } from "../drivers/test-recordings.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import type { ProcessHandle, ProcessResult, ProcessRunner } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

/** why: the host as Xcode 27.2 left it when the recordings were made: every call answers what `xcrun` printed then, and a call nobody recorded fails the test. The driver reads its catalog scoped to its set, which nobody recorded; device types and runtimes are the machine's whatever the set, so that call gets the unscoped recording. */
class RecordedXcode implements ProcessRunner {
  readonly commands: string[] = [];

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  spawn(command: string, args: readonly string[]): ProcessHandle {
    this.commands.push([command, ...args].join(" "));
    const scope = args[1] === "--set" && args[4] === "-j" && args[5] === "devicetypes";
    const result = recorded(command, scope ? [args[0] ?? "", ...args.slice(3)] : args);
    return new ScriptedProcessRunner([{ match: { args: [...args], command }, result }]).spawn(
      command,
      args,
    );
  }

  spawnStreaming(command: string, args: readonly string[]): never {
    throw new Error(`the recorded host streams no process: ${command} ${args.join(" ")}`);
  }
}

/** why: a worker's dispatcher over the real iOS driver, its catalog read from the recorded `simctl list`; the fake driver of `buildDispatcher` serves Android and words its refusals its own way. */
async function worker(downloadsPolicy: "never" | "on-request") {
  const clock = new FakeClock(1_000);
  const host = new RecordedXcode();
  const driver = await IosSimctlDriver.create({
    clock,
    database: await memorySourceDatabase(),
    driverConfig: { deviceRoot: "/Devices" },
    filesystem: new MemoryFilesystem(),
    idGenerator: { generate: () => "device-1" },
    instanceId: "instance-1",
    processRunner: host,
    simlockHome: "/home/.simlock",
  });
  const { dispatcher } = await buildDispatcher({
    clock,
    downloadsPolicy,
    driverOptions: { platform: "android" },
    extraDrivers: [driver],
  });
  return { dispatcher, host };
}

const DISABLED = '(downloads are disabled by configuration: downloads.policy is "never")';

// why: in the recording, iOS 26.0 is not installed (26.4 is) and pairs with iPhone 16; nothing installed pairs with iPhone 8, whose range ends at 16.9, above the 16.0 download floor.
const rows = [
  {
    name: "exact version not installed",
    request: { model: "iPhone 16", osVersion: "26.0" },
    onRequest:
      "iOS 26.0 is not installed; pass --allow-download (or set downloads.policy) to download it",
    never: `iOS 26.0 is not installed ${DISABLED}`,
  },
  {
    name: "exact version not installed, with --allow-download",
    request: { allowDownload: true, model: "iPhone 16", osVersion: "26.0" },
    onRequest: undefined,
    never: `iOS 26.0 is not installed ${DISABLED}`,
  },
  {
    name: "no version, no installed runtime pairs with the model",
    request: { model: "iPhone 8" },
    onRequest:
      "No installed iOS runtime pairs with iPhone 8; pass --allow-download (or set downloads.policy) to download a compatible runtime",
    never: `No installed iOS runtime pairs with iPhone 8 ${DISABLED}`,
  },
] as const;

async function refusalOf(
  built: Awaited<ReturnType<typeof worker>>,
  request: Readonly<Record<string, unknown>>,
) {
  const refusal: unknown = await built.dispatcher
    .dispatch(
      "lease.request",
      { noWait: true, platform: "ios", requesterId: "a", ...request },
      session(),
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  return {
    code: classifyError(refusal),
    message: refusal instanceof Error ? refusal.message : "granted",
  };
}

// why: the remedy is worded by the iOS driver and the policy's reason by the lease dispatcher, so the refusal is tested where a user meets it: the worker's dispatcher over the real iOS driver.
describe("RUNTIME_MISSING refusals of an iOS lease under downloads.policy never", () => {
  it("refuses every lease whose iOS runtime is missing, with or without --allow-download, with RUNTIME_MISSING, no download started and a message that ends with the policy as its reason and never tells the caller to pass --allow-download or set downloads.policy, while under on-request the same refusal still gives that advice", async () => {
    const onRequest = [];
    for (const row of rows) {
      if (row.onRequest === undefined) continue;
      const refusal = await refusalOf(await worker("on-request"), row.request);
      onRequest.push({ row: row.name, ...refusal });
    }
    expect(onRequest).toEqual(
      rows.flatMap((row) =>
        row.onRequest === undefined
          ? []
          : [{ row: row.name, code: "RUNTIME_MISSING", message: row.onRequest }],
      ),
    );

    const never = [];
    for (const row of rows) {
      const built = await worker("never");
      const refusal = await refusalOf(built, row.request);
      const downloads = built.host.commands.filter((command) => command.includes("xcodebuild"));
      never.push({ row: row.name, ...refusal, downloads });
    }
    expect(never).toEqual(
      rows.map((row) => ({
        row: row.name,
        code: "RUNTIME_MISSING",
        message: row.never,
        downloads: [],
      })),
    );
  });
});
