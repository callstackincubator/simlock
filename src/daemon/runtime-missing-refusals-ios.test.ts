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

const admin = session({ principal: "operator", role: "admin" });

/** why: the host as Xcode 27.2 left it when the recordings were made: every call answers what `xcrun` printed then, and a call nobody recorded fails the test. The driver reads its catalog scoped to its set, which nobody recorded; device types and runtimes are the machine's whatever the set, so that call gets the unscoped recording. */
class RecordedXcode implements ProcessRunner {
  readonly commands: string[] = [];

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  spawn(command: string, args: readonly string[]): ProcessHandle {
    this.commands.push([command, ...args].join(" "));
    // why: the recording holds no download; an install the recorded catalog already satisfies ends at once, so the call that starts one is all the test reads.
    if (command === "xcodebuild") {
      return new ScriptedProcessRunner([
        { match: { args: [...args], command }, result: { code: 0, stderr: "", stdout: "" } },
      ]).spawn(command, args);
    }
    const scope =
      args[1] === "--set" &&
      ((args[4] === "-j" && args[5] === "devicetypes") || args[3] === "runtime");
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
    seedVerbs: {
      ensureSeed: async () => ({ leases: 0, settled: false, sourceId: "made" }),
      settleSeed: async () => {
        throw new Error("unreachable");
      },
    },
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
      // why: the same idempotency key three times: the replays come from the request book, which stored the refusal as it was first made, so each must read as the first did.
      const keyed = { ...row.request, idempotencyKey: `k-${row.name}` };
      const answers = [
        await refusalOf(built, keyed),
        await refusalOf(built, keyed),
        await refusalOf(built, keyed),
      ];
      const downloads = built.host.commands.filter((command) => command.includes("xcodebuild"));
      never.push({ row: row.name, answers, downloads });
    }
    expect(never).toEqual(
      rows.map((row) => ({
        row: row.name,
        answers: Array.from({ length: 3 }, () => ({
          code: "RUNTIME_MISSING",
          message: row.never,
        })),
        downloads: [],
      })),
    );
  });
});

// why: `simlock seed` builds its own advice (`dispatcher-seed.ts`), since it never downloads; it names the command to run, so the command is run as a user would type it, against the driver that refused.
describe("RUNTIME_MISSING refusals of an iOS seed", () => {
  it("names, for a model no installed runtime pairs with and no version, an install command that starts the iOS download it asks for", async () => {
    const built = await worker("on-request");
    const refusal: unknown = await built.dispatcher
      .dispatch("seed.make", { model: "iPhone 8", platform: "ios" }, admin)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    const message = refusal instanceof Error ? refusal.message : "granted";
    const component = /simlock component install ios (\S+)/.exec(message)?.[1];
    const downloads = () => built.host.commands.filter((line) => line.includes("xcodebuild"));

    expect(classifyError(refusal)).toBe("RUNTIME_MISSING");
    expect(component, message).toBeDefined();
    expect(downloads()).toEqual([]);

    // why: the recorded catalog gains no runtime from the download, so the install ends in its own verification failure after it has started the download; the call is what the claim reads.
    await built.dispatcher
      .dispatch("component.install", { platform: "ios", version: component ?? "" }, admin)
      .catch(() => undefined);

    expect(downloads(), message).toEqual([
      component === "latest"
        ? "xcodebuild -downloadPlatform iOS"
        : `xcodebuild -downloadPlatform iOS -buildVersion ${component}`,
    ]);
  });
});

const NOT_AN_IOS_DEVICE = (model: string) =>
  `No installed runtime pairs with ${model}; Simlock installs iOS runtimes only, and this device type needs another platform's`;

// why: a watch, a TV and a Vision model pair with watchOS, tvOS and visionOS runtimes, which `component install ios` never installs, so the refusal of a lease or a seed that names one names no component and starts no download.
describe("RUNTIME_MISSING refusals for a model that pairs with no iOS runtime", () => {
  it("refuses a lease with or without --allow-download, and a seed, for a watch and a TV model with no version, naming no install command, telling no one to pass --allow-download and starting no download, while an iPhone's refusal still names the iOS component", async () => {
    const built = await worker("on-request");
    const seen = [];
    for (const model of ["Apple Watch Series 10 (46mm)", "Apple TV 4K (3rd generation)"]) {
      const lease = await refusalOf(built, { model });
      const allowed = await refusalOf(built, { allowDownload: true, model });
      const seed: unknown = await built.dispatcher
        .dispatch("seed.make", { model, platform: "ios" }, admin)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      seen.push({
        model,
        lease,
        allowed,
        seed: classifyError(seed),
        seedMessage: seed instanceof Error ? seed.message : "granted",
      });
    }
    expect(seen).toEqual(
      ["Apple Watch Series 10 (46mm)", "Apple TV 4K (3rd generation)"].map((model) => ({
        model,
        lease: { code: "RUNTIME_MISSING", message: NOT_AN_IOS_DEVICE(model) },
        allowed: { code: "RUNTIME_MISSING", message: NOT_AN_IOS_DEVICE(model) },
        seed: "RUNTIME_MISSING",
        seedMessage: NOT_AN_IOS_DEVICE(model),
      })),
    );
    expect(built.host.commands.filter((command) => command.includes("xcodebuild"))).toEqual([]);

    const phone: unknown = await built.dispatcher
      .dispatch("seed.make", { model: "iPhone 8", platform: "ios" }, admin)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(phone instanceof Error ? phone.message : "granted").toMatch(
      /simlock component install ios \S+/,
    );
  });
});
