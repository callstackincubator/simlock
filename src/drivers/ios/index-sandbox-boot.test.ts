import { describe, expect, it } from "vitest";

import { FakeProcessTable, MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
import {
  baseProfile,
  catalogListed,
  checkCall,
  compileValues,
  done,
  jail,
  jailDirectory,
  jailFolder,
  lsofCalls,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  simlockHome,
  startSandboxed,
  udid,
  xcodeContents,
} from "./test-jail.js";
import { driverData, simctl } from "./test-slim.js";

const prepareFull = { mode: "full", purpose: "prepare" } as const;

describe("a sandboxed worker's lease boot (ADR 0103 section 1)", () => {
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
          command: `${jailDirectory}/simlock-jail`,
          args: [
            "compile",
            `${jailFolder}/profile.sb`,
            `${jailFolder}/profile`,
            ...compileValues(),
          ],
        },
      },
      {
        match: simctl("boot", udid),
        onSpawn: async () => {
          seenAtBoot["profile.sb"] = await filesystem.exists(`${jailFolder}/profile.sb`);
          seenAtBoot["grants"] = (await filesystem.readFile(`${jailFolder}/grants`)) === "";
          seenAtBoot["token"] = (await filesystem.readFile(`${jailFolder}/token`)) === "device";
        },
      },
      { match: simctl("bootstatus", udid, "-b") },
      { match: simctl("listapps", udid) },
      lsofCalls(500),
      checkCall(),
    ]);
    await filesystem.mkdirp(jailFolder);
    await filesystem.writeFileAtomic(`${jailFolder}/ack`, "7");
    await filesystem.writeFileAtomic(`${jailFolder}/grants`, "1 grant x y\n");
    const driver = await startSandboxed(runner, { processTable: table }, filesystem);

    await driver.makeReady({ address: udid, deviceId: udid, driverData }, prepareFull);

    const profile = await filesystem.readFile(`${jailFolder}/profile.sb`);
    expect(profile.startsWith(baseProfile)).toBe(true);
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:8081"))');
    expect(profile).toContain(
      `(deny network-outbound (require-all (remote tcp "localhost:3000") (require-not (extension "com.simlock.loopback.${udid}.3000"))))`,
    );
    expect(seenAtBoot).toEqual({ "profile.sb": true, grants: true, token: true });
    expect(await filesystem.exists(`${jailFolder}/ack`)).toBe(false);
    const env = (verb: string) =>
      runner.calls.find((call) => call.args.includes(verb) && call.command === "xcrun")?.options
        .env;
    expect(env("boot")).toEqual({
      ...jail.baseEnvironment,
      SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: `${jailDirectory}/libsimlock-jail.dylib`,
      SIMCTL_CHILD_SIMLOCK_JAIL_DIR: `${simlockHome}/jail`,
    });
    expect(env("bootstatus")).toBeUndefined();
  });
});
