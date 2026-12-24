import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import {
  jailDirectory,
  plantJailFiles,
  platformCalls,
  simlockHome,
  startSandboxed,
} from "../../test-jail.js";

describe("a sandboxed worker's xcrun for agent-device (ADR 0103, I17)", () => {
  const bin = join(simlockHome, "jail/bin");

  it("a sandboxed start writes the xcrun and xcodebuild scripts and names their folder for agent-device", async () => {
    const filesystem = new MemoryFilesystem();
    await plantJailFiles(filesystem);
    const driver = await startSandboxed(new ScriptedProcessRunner(platformCalls()), {}, filesystem);

    expect(driver.agentDeviceEnvironment()).toEqual({ SIMLOCK_IOS_XCRUN_DIR: bin });
    for (const name of ["xcrun", "xcodebuild"]) {
      expect((await filesystem.stat(`${bin}/${name}`)).mode).toBe(0o755);
    }
    const xcrun = await filesystem.readFile(`${bin}/xcrun`);
    expect(xcrun).toContain("real_xcrun='/usr/bin/xcrun'");
    expect(xcrun).toContain(`'${join(jailDirectory, "libsimlock-jail.dylib")}'`);
    expect(xcrun).toContain(`SIMCTL_CHILD_SIMLOCK_JAIL_DIR='${join(simlockHome, "jail")}'`);
    expect(await filesystem.readFile(`${bin}/xcodebuild`)).toContain(
      "real_xcodebuild='/usr/bin/xcodebuild'",
    );
  });

  it("without ios.sandbox the driver writes no scripts and names no folder", async () => {
    const filesystem = new MemoryFilesystem();
    const driver = await startSandboxed(
      new ScriptedProcessRunner([]),
      { config: { sandbox: { enabled: false, reversePorts: [8081] } } },
      filesystem,
    );

    expect(driver.agentDeviceEnvironment()).toEqual({});
    expect(await filesystem.exists(bin)).toBe(false);
  });
});
