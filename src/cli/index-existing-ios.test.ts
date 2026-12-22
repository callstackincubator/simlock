import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { NodeFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { runCli } from "./index.js";
import { outputCapture, realCliEnvironmentPorts } from "./test-index.js";

const PHONE = "11111111-1111-4111-8111-111111111111";
const DUO = "ABCDEF22-2222-4222-8222-222222222222";
const WATCH = "33333333-3333-4333-8333-333333333333";
const NAMES = { [DUO]: "iPhone Duo 1", [PHONE]: "iPhone 18 Pro 1" };

async function host() {
  const home = await mkdtemp(join(tmpdir(), "simlock-existing-ios-"));
  onTestFinished(() => rm(home, { force: true, recursive: true }));
  const folder = (udid: string) =>
    join(home, "Library", "Developer", "CoreSimulator", "Devices", udid);
  for (const udid of Object.keys(NAMES)) {
    await mkdir(folder(udid), { recursive: true });
    await writeFile(join(folder(udid), "device.plist"), "");
  }
  await mkdir(folder(WATCH), { recursive: true });
  await writeFile(join(folder(WATCH), "device.plist"), "");
  const names: Record<string, string> = { ...NAMES };
  const xcode = { code: 0 };
  const listed = (entries: Record<string, string>) =>
    Object.entries(entries).map(([udid, name]) => ({ isAvailable: true, name, udid }));
  const run = async (...argv: string[]) => runWith({}, "existing-ios", ...argv);
  const runWith = async (env: NodeJS.ProcessEnv, ...argv: string[]) => {
    const runtime = "com.apple.CoreSimulator.SimRuntime";
    const stdout = JSON.stringify({
      devices: {
        [`${runtime}.iOS-27-3`]: listed(names),
        [`${runtime}.watchOS-27-3`]: listed({ [WATCH]: "Apple Watch" }),
      },
    });
    // why: every command builds its own environment, as separate `simlock` processes do.
    const ports = {
      ...realCliEnvironmentPorts(new NodeFilesystem()),
      homeDirectory: home,
      hostPlatform: "darwin" as const,
      // why: the only process a command may start is this read; any other simctl verb, which could change the simulator, fails the command.
      processRunner: new ScriptedProcessRunner([
        {
          match: { args: ["simctl", "list", "devices", "-j"], command: "/usr/bin/xcrun" },
          result: { code: xcode.code, stderr: "", stdout },
        },
      ]),
    };
    const output = outputCapture(ports, env);
    const code = await runCli(argv, output.environmentWith());
    const json = output.stdout.startsWith("Usage")
      ? undefined
      : JSON.parse(output.stdout || "null");
    return {
      calls: ports.processRunner.calls,
      code,
      error: output.stderr,
      json,
      out: output.stdout,
    };
  };
  return { folder, names, run, runWith, xcode };
}

describe("simlock existing-ios", () => {
  it("leases a registered simulator to one caller at a time, until its lease is released", async () => {
    const { run } = await host();
    await run("register", PHONE);
    await run("register", DUO.toLowerCase());

    const first = await run("lease", "iPhone Duo");
    expect(first).toMatchObject({ code: 0, json: { name: "iPhone Duo 1", udid: DUO } });

    const refused = await run("lease", "iPhone Duo");
    expect(refused.code).not.toBe(0);
    expect(refused.error).toContain("No matching registered simulator is free.");

    expect((await run("release", first.json.leaseId)).code).toBe(0);
    expect(await run("lease", "iPhone Duo")).toMatchObject({ code: 0, json: { udid: DUO } });
  });

  it("keeps a leased simulator registered, and forgets it once it is free", async () => {
    const { run } = await host();
    await run("register", PHONE);
    const { json } = await run("lease");

    expect((await run("unregister", PHONE)).code).not.toBe(0);
    expect((await run("list")).json).toMatchObject([{ leaseId: json.leaseId, udid: PHONE }]);

    await run("release", json.leaseId);
    expect((await run("unregister", PHONE)).code).toBe(0);
    expect((await run("list")).json).toEqual([]);
  });

  it("neither registers a simulator the daemon manages nor leases one it marked later", async () => {
    const { folder, run } = await host();
    expect((await run("register", DUO)).code).toBe(0);

    await writeFile(join(folder(PHONE), "simlock-mark.json"), "{}");
    const refused = await run("register", PHONE);

    expect(refused.code).not.toBe(0);
    expect(refused.error).toContain("already managed by Simlock");
    expect((await run("list")).json).toMatchObject([{ udid: DUO }]);

    await run("release", (await run("lease")).json.leaseId);
    await writeFile(join(folder(DUO), "simlock-mark.json"), "{}");
    expect((await run("lease")).error).toContain("No matching registered simulator is free.");
  });

  it("registers iOS simulators only", async () => {
    const { run } = await host();
    expect((await run("register", PHONE)).code).toBe(0);
    expect((await run("register", WATCH)).code).not.toBe(0);
  });

  it("lists and leases a simulator renamed in Xcode under its new name", async () => {
    const { names, run } = await host();
    await run("register", PHONE);
    names[PHONE] = "Signed in";

    expect((await run("list")).json).toMatchObject([{ name: "Signed in", udid: PHONE }]);
    expect((await run("lease", "Signed")).json).toMatchObject({ name: "Signed in", udid: PHONE });
  });

  it("lists the lease to release when Xcode cannot list its simulators", async () => {
    const { run, xcode } = await host();
    await run("register", PHONE);
    const { leaseId } = (await run("lease")).json;
    xcode.code = 1;

    const listed = await run("list");
    expect(listed).toMatchObject({ code: 0, json: [{ leaseId, name: "iPhone 18 Pro 1" }] });
    expect((await run("release", listed.json[0].leaseId)).code).toBe(0);
  });

  it("prints its usage for --help after an operation, and leases nothing", async () => {
    const { run } = await host();
    await run("register", PHONE);
    const help = await run("lease", "--help");

    expect(help).toMatchObject({ calls: [], code: 0 });
    expect(help.out).toContain("Usage: simlock existing-ios");
    expect((await run("list")).json).toMatchObject([{ leaseId: null }]);
  });

  it("refuses a remote SIMLOCK_URL unless --local overrides it", async () => {
    const { runWith } = await host();
    const env = { SIMLOCK_TOKEN: "slk_t", SIMLOCK_URL: "https://farm.example.com" };

    expect(await runWith(env, "--local", "existing-ios", "list")).toMatchObject({
      code: 0,
      json: [],
    });
    expect((await runWith(env, "existing-ios", "list")).error).toContain("runs locally on macOS");
  });
});
