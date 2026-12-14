import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import { AdbTools } from "./adb-tools.js";
import { AvdConfig, type Graphics } from "./avd-config.js";

// why: AvdConfig is a part of a decomposed module (ADR 0063 §2). The hash is judged against
// a stored value, so a changed input or order would make every seed stale; only a test that
// builds the part can pin it to a value no driver run would show.
describe("AvdConfig", () => {
  it("reads a source hashed on 059a270 as made under the graphics that hash holds, and hashes a source made now naming its graphics whatever they are", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/devices/android/seed");
    await filesystem.writeFileAtomic(
      "/devices/android/seed/config.ini",
      [
        "hw.device.hash2=abc",
        "hw.ramSize=2048",
        "image.sysdir.1=system-images/android-35/google_apis/arm64-v8a/",
        "disk.dataPartition.size=6G",
        "skin.name=pixel",
        "simlock.mark=tok",
        "",
      ].join("\n"),
    );
    const processRunner = new ScriptedProcessRunner([]);
    const adbTools = new AdbTools({
      adb: "/sdk/adb",
      adbServerPort: 5038,
      baseEnv: {},
      clock: new FakeClock(),
      deviceRoot: "/devices/android",
      emulator: "/sdk/emulator",
      processRunner,
    });
    const hashWith = (graphics: Graphics) =>
      new AvdConfig({
        adb: "/sdk/adb",
        adbTools,
        filesystem,
        idGenerator: { generate: () => "id" },
        graphics,
        cores: undefined,
        seedOnlyInputs: [],
      }).currentConfigHash(
        "/devices/android/seed",
        "system-images;android-35;google_apis;arm64-v8a@3",
        "seed",
        "35.4.9",
        graphics,
      );

    await expect(hashWith({ headless: false, gpu: "auto" })).resolves.toBe("c3884f63");
    await expect(hashWith({ headless: true, gpu: "host" })).resolves.toBe("2be943cb");

    const graphicsOfHash = (storedHash: string, gpu = "auto") =>
      new AvdConfig({
        adb: "/sdk/adb",
        adbTools,
        filesystem,
        idGenerator: { generate: () => "id" },
        graphics: { headless: false, gpu },
        cores: undefined,
        seedOnlyInputs: [],
      }).graphicsOf(
        "/devices/android/seed",
        "system-images;android-35;google_apis;arm64-v8a@3",
        "seed",
        "35.4.9",
        storedHash,
      );
    await expect(graphicsOfHash("8e6ae1fe")).resolves.toEqual({ headless: false, gpu: "auto" });
    await expect(graphicsOfHash("2be943cb")).resolves.toEqual({ headless: true, gpu: "host" });
    const paddedHash = await hashWith({ headless: false, gpu: "host " });
    await expect(graphicsOfHash(paddedHash, "host ")).resolves.toEqual({
      headless: false,
      gpu: "host",
    });
    await expect(graphicsOfHash("00000000")).resolves.toBeUndefined();
  });
});
