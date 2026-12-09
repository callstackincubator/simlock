import { describe, expect, it } from "vitest";

import { AppFilesError } from "../../driver-api/io/app-files/index.js";
import { type VirtualDriverDevice } from "../../driver-api/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { tarOf } from "../../test-support/tar.js";
import { createDriver } from "./test-index.js";
import { driverData, simctl } from "./test-slim.js";

const CONTAINER = "/Containers/Data/Application/ABC";
const APP = "com.acme.app";
const simulator: VirtualDriverDevice = {
  address: driverData.udid,
  deviceId: "dev_1",
  driverData,
  physical: false,
};
const lookup = simctl("get_app_container", driverData.udid, APP, "data");

async function rig(
  outcome: Partial<ScriptedProcessExpectation> = {
    result: { code: 0, stderr: "", stdout: `${CONTAINER}\n` },
  },
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(CONTAINER);
  const runner = new ScriptedProcessRunner([{ match: lookup, ...outcome }]);
  const driver = await createDriver(runner, new FakeClock(), filesystem);
  const archive = "/worker/archive.tar";
  await filesystem.mkdirp("/worker");
  const write = async (to: string, signal = new AbortController().signal) =>
    driver.appFiles.write(simulator, { app: APP, archive, to }, signal);
  const archived = async (entries: Parameters<typeof tarOf>[0]) => {
    await filesystem.writeFileStream(archive, new Response(tarOf(entries)).body as never);
  };
  return { archived, filesystem, runner, write };
}

describe("the iOS driver's copy into an app", () => {
  it("unpacks the archive into the container path, keeps what is there, replaces a file, and refuses an unknown app, a failed simctl and a path that leaves the container", async () => {
    const archive = [
      { content: "A", name: "a.txt" },
      { content: "B", name: "sub/b.txt" },
    ] as const;

    const fresh = await rig();
    await fresh.archived(archive);
    await fresh.write("Documents/new");
    expect(fresh.runner.calls.map((call) => [call.command, ...call.args])).toEqual([
      ["xcrun", ...lookup.args],
    ]);
    expect(await fresh.filesystem.readFile(`${CONTAINER}/Documents/new/a.txt`)).toBe("A");
    expect(await fresh.filesystem.readFile(`${CONTAINER}/Documents/new/sub/b.txt`)).toBe("B");

    const existing = await rig();
    await existing.filesystem.mkdirp(`${CONTAINER}/Documents`);
    await existing.filesystem.writeFileAtomic(`${CONTAINER}/Documents/keep.txt`, "K");
    await existing.filesystem.writeFileAtomic(`${CONTAINER}/Documents/a.txt`, "OLD");
    await existing.archived(archive);
    await existing.write("Documents");
    expect(await existing.filesystem.readFile(`${CONTAINER}/Documents/keep.txt`)).toBe("K");
    expect(await existing.filesystem.readFile(`${CONTAINER}/Documents/a.txt`)).toBe("A");

    const whole = await rig();
    await whole.archived(archive);
    await whole.write(".");
    expect(await whole.filesystem.readFile(`${CONTAINER}/a.txt`)).toBe("A");

    const refusals: [string, Partial<ScriptedProcessExpectation>, string, string][] = [
      [
        "an app simctl does not know",
        { result: { code: 2, stderr: "No such app", stdout: "" } },
        "UNKNOWN_APP",
        "",
      ],
      [
        "a system app, printed as (null)",
        { result: { code: 0, stderr: "", stdout: "(null)\n" } },
        "UNKNOWN_APP",
        "",
      ],
      [
        "another simctl failure",
        { result: { code: 1, stderr: "Invalid device state", stdout: "" } },
        "APP_FILES_FAILED",
        "Invalid device state",
      ],
    ];
    for (const [title, outcome, code, message] of refusals) {
      const refused = await rig(outcome);
      await refused.archived(archive);
      const failure = await refused.write("Documents").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, title).toBeInstanceOf(AppFilesError);
      expect(failure, title).toMatchObject({ code });
      if (message !== "") expect((failure as Error).message, title).toContain(message);
      expect(await refused.filesystem.exists(`${CONTAINER}/Documents`), title).toBe(false);
    }

    const linked = await rig();
    await linked.filesystem.mkdirp("/outside");
    await linked.filesystem.symlink("/outside", `${CONTAINER}/link`);
    await linked.archived(archive);
    await expect(linked.write("link/x")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await linked.filesystem.exists("/outside/x")).toBe(false);
  });

  it("is refused for a physical device, and an aborted signal ends the running simctl and rejects with its reason", async () => {
    const hanging = await rig({ hangs: true });
    await hanging.archived([{ content: "A", name: "a.txt" }]);
    const driver = await createDriver(new ScriptedProcessRunner([]), new FakeClock());
    expect(driver.appFiles.supports(simulator)).toBe(true);
    expect(driver.appFiles.supports({ ...simulator, enrolledApps: [], physical: true })).toBe(
      false,
    );

    const controller = new AbortController();
    const running = hanging.write("Documents", controller.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    controller.abort(new Error("lease ended"));
    expect(await running).toEqual(new Error("lease ended"));
    expect(await hanging.filesystem.exists(`${CONTAINER}/Documents`)).toBe(false);
  });
});
