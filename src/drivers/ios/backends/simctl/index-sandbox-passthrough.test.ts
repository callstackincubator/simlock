import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { createDriver } from "../../test-index.js";
import { plantJailFiles, platformCalls, startSandboxed, udid } from "../../test-jail.js";
import { deviceRoot } from "../../test-slim.js";

const comeBack =
  "it would let the simulator come back without its sandbox. Release the lease for a fresh device instead.";
const outside = "it runs a program outside the simulator's sandbox.";
const screen =
  "it writes a file of the worker. Use the console's Screen tab or agent-device's screenshot instead.";
const workerFile = "it reads or writes a file of the worker.";

const refusal = (verb: string, reason: string) =>
  `Refusing \`simctl ${verb}\` on a sandboxed worker: ${reason}`;

/** why: every row names the lease's UDID, so the local CLI (nothing filled in) and `device.exec` (the UDID checked) read the same words. */
const refused: readonly (readonly [readonly string[], string, string?])[] = [
  [["boot", udid], refusal("boot", comeBack)],
  [["shutdown", udid], refusal("shutdown", comeBack)],
  [["reboot", udid], refusal("reboot", comeBack)],
  [["pbsync", udid, "host"], refusal("pbsync", "it reaches the worker's pasteboard.")],
  [
    ["upgrade", udid, "com.apple.CoreSimulator.SimRuntime.iOS-27-2"],
    refusal(
      "upgrade",
      "it would let the simulator come back without its sandbox. Release the lease and lease the version you need with `simlock lease --platform ios --os <version>`.",
    ),
    "Refusing `simlock simctl upgrade`: it moves the simulator to another runtime, and Simlock would go on recording the old one. Release the lease and lease the version you need with `simlock lease --platform ios --os <version>`.",
  ],
  [["bootstatus", udid, "-b"], refusal("bootstatus", comeBack)],
  [["bootstatus", "-b", udid], refusal("bootstatus", comeBack)],
  [["bootstatus", udid, "-cb"], refusal("bootstatus", comeBack)],
  [["bootstatus", udid, "-bd"], refusal("bootstatus", comeBack)],
  [["spawn", "-s", udid, "/bin/sh"], refusal("spawn", outside)],
  [["spawn", "--standalone", udid, "/bin/sh"], refusal("spawn", outside)],
  [["spawn", "-ws", udid, "/bin/sh"], refusal("spawn", outside)],
  [["launch", "--foo", udid, "com.x"], refusal("launch", workerFile)],
  [["install", udid, "-z"], refusal("install", workerFile)],
  [["launch", udid, "--stdout=/tmp/x", "com.x"], refusal("launch", workerFile)],
  [["launch", "--stderr=/tmp/x", udid, "com.x"], refusal("launch", workerFile)],
  [["launch", "--stdout", "/tmp/x", udid, "com.x"], refusal("launch", workerFile)],
  [["io", udid, "screenshot", "x.png"], refusal("io", screen)],
  [["keychain", udid, "add-root-cert", "x.pem"], refusal("keychain", workerFile)],
  [["diagnose", `--udid=${udid}`], refusal("diagnose", workerFile)],
  [["push", udid, "com.x", "payload.json"], refusal("push", workerFile)],
  [["list", "--json-output=/tmp/x"], refusal("list", workerFile)],
  [["constructor", udid], refusal("constructor", workerFile)],
  [["launch", "-a", "arm64", udid, "--stdout=/tmp/x", "com.x"], refusal("launch", workerFile)],
  [["launch", "-w", "X", udid, "--stdout=/tmp/x", "com.x"], refusal("launch", workerFile)],
];

const allowed: readonly (readonly string[])[] = [
  ["install", udid, "App.ipa"],
  ["addmedia", udid, "photo.jpg"],
  ["launch", udid, "com.x"],
  ["launch", udid, "com.x", "-FIRDebugEnabled", "YES"],
  ["launch", "--console", "-a", "arm64", udid, "com.x"],
  ["spawn", udid, "/bin/sh", "-c", "id"],
  ["spawn", "-w", udid, "/bin/ls"],
  ["spawn", udid, "-", "--foo"],
  ["bootstatus", udid],
  ["bootstatus", udid, "-c"],
  ["push", udid, "com.x", "-"],
  ["location", udid, "set", "-33.8,151.2"],
  ["list", "-j", "devices"],
];

describe("a sandboxed worker's simctl passthrough (ADR 0103 section 5)", () => {
  it("passes only allow-listed verbs and options and refuses the rest with PASSTHROUGH_REFUSED and a reason, and without the sandbox today's rules hold", async () => {
    const filesystem = new MemoryFilesystem();
    await plantJailFiles(filesystem);
    const sandboxed = await startSandboxed(
      new ScriptedProcessRunner(platformCalls()),
      {},
      filesystem,
    );
    const plain = await createDriver(new ScriptedProcessRunner([]));
    const simulator = { address: "", deviceId: udid, driverData: {}, physical: false } as const;
    const contexts = [
      [undefined, { hasTerminal: true, platform: "ios" }],
      [simulator, { hasTerminal: false, platform: "ios" }],
    ] as const;

    for (const [device, context] of contexts) {
      for (const [args, message, plainRefusal] of refused) {
        await expect(
          sandboxed.passthrough("simctl", device, args, context),
          args.join(" "),
        ).rejects.toMatchObject({ message, tool: "simctl" });
        const unsandboxed = expect(
          plain.passthrough("simctl", device, args, context),
          `unsandboxed ${args.join(" ")}`,
        );
        if (plainRefusal === undefined) {
          await unsandboxed.resolves.toMatchObject({ command: "xcrun" });
        } else {
          await unsandboxed.rejects.toMatchObject({ message: plainRefusal, tool: "simctl" });
        }
      }
      for (const args of allowed) {
        await expect(
          sandboxed.passthrough("simctl", device, args, context),
          args.join(" "),
        ).resolves.toEqual({
          args: ["simctl", "--set", deviceRoot, ...args],
          command: "xcrun",
          env: {},
        });
      }
    }
    // why: a lease holder leaves the UDID out; the device is filled in first (ADR 0047), then the list reads the words.
    const context = { hasTerminal: false, platform: "ios" } as const;
    await expect(
      sandboxed.passthrough("simctl", simulator, ["launch", "--stdout=/tmp/x", "com.x"], context),
    ).rejects.toMatchObject({ message: refusal("launch", workerFile) });
    await expect(
      sandboxed.passthrough("simctl", simulator, ["launch", "com.x", "-v"], context),
    ).resolves.toMatchObject({
      args: ["simctl", "--set", deviceRoot, "launch", udid, "com.x", "-v"],
    });
    await expect(
      sandboxed.passthrough("simctl", simulator, ["install", "booted", "App.ipa"], context),
    ).rejects.toMatchObject({ message: expect.stringContaining("it names device booted") });
    // why: the sandbox refuses these with any device, so the advice to name one would not help.
    for (const [args, reason] of [
      [["diagnose"], workerFile],
      [["pbsync", "booted", "host"], "it reaches the worker's pasteboard."],
    ] as const) {
      await expect(sandboxed.passthrough("simctl", simulator, args, context)).rejects.toMatchObject(
        { message: refusal(args[0], reason) },
      );
    }
  });
});
