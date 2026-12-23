import { describe, expect, it } from "vitest";

import { AppFilesError } from "../../../../driver-api/io/app-files/index.js";
import { type VirtualDriverDevice } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem, NodeTreeArchive } from "../../../../ports/filesystem/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../../ports/process/testing.js";
import { tarOf } from "../../../../test-support/tar.js";
import { createDriver } from "../../test-index.js";
import { driverData, simctl } from "../../test-slim.js";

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
  lookups = 1,
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(CONTAINER);
  const runner = new ScriptedProcessRunner(
    Array.from({ length: lookups }, () => ({ match: lookup, ...outcome })),
  );
  const driver = await createDriver(runner, new FakeClock(), filesystem);
  const archive = "/worker/archive.tar";
  await filesystem.mkdirp("/worker");
  const write = async (to: string, signal = new AbortController().signal) =>
    driver.appFiles.write(simulator, { app: APP, archive, to }, signal);
  const archived = async (entries: Parameters<typeof tarOf>[0]) => {
    await filesystem.writeFileStream(archive, new Response(tarOf(entries)).body as never);
  };
  return { archived, driver, filesystem, runner, write };
}

describe("the iOS driver's copy into an app", () => {
  it("unpacks the archive into the container path, keeps what is there, replaces a file and a link, copies a link inside the folder again, refuses an unknown app, a failed simctl, a path that leaves the container and a physical device, and ends the running simctl with an aborted signal's reason", async () => {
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

    const below = await rig();
    await below.filesystem.mkdirp("/outside");
    await below.filesystem.mkdirp(`${CONTAINER}/Documents`);
    await below.filesystem.symlink("/outside", `${CONTAINER}/Documents/shared`);
    await below.filesystem.symlink("/outside/new", `${CONTAINER}/Documents/a.txt`);
    await below.archived([
      { content: "A", name: "a.txt" },
      { content: "V", name: "shared/victim.txt" },
    ]);
    await expect(below.write("Documents")).rejects.toMatchObject({ code: "APP_FILES_FAILED" });
    expect(await below.filesystem.exists("/outside/victim.txt")).toBe(false);
    expect(await below.filesystem.exists("/outside/new")).toBe(false);

    const replaced = await rig();
    await replaced.filesystem.mkdirp("/outside");
    await replaced.filesystem.mkdirp(`${CONTAINER}/Documents`);
    await replaced.filesystem.symlink("/outside/new", `${CONTAINER}/Documents/a.txt`);
    await replaced.archived([{ content: "A", name: "a.txt" }]);
    await replaced.write("Documents");
    expect(await replaced.filesystem.exists("/outside/new")).toBe(false);
    expect(await replaced.filesystem.readFile(`${CONTAINER}/Documents/a.txt`)).toBe("A");

    const again = await rig(undefined, 2);
    await again.archived([
      { content: "A", name: "a.txt" },
      { linkname: "a.txt", name: "current", type: "symlink" },
    ]);
    await again.write("Documents");
    await again.write("Documents");
    expect(await again.filesystem.readFile(`${CONTAINER}/Documents/current`)).toBe("A");

    const stopped = await rig();
    await stopped.archived(archive);
    const early = new AbortController();
    early.abort(new Error("lease ended"));
    await expect(stopped.write("Documents", early.signal)).rejects.toEqual(
      new Error("lease ended"),
    );
    expect(await stopped.filesystem.exists(`${CONTAINER}/Documents/a.txt`)).toBe(false);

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

describe("the iOS driver's copy out of an app", () => {
  it("archives a file or a folder of the container under its last part, leaves out a link that leads out, tells the size as the archive is written, and refuses a path that is not there, a link in the path that leads out, an unknown app and a size the caller does not admit, and stops writing the archive and ends the running simctl with an aborted signal's reason", async () => {
    const { driver, filesystem } = await rig(undefined, 6);
    await filesystem.mkdirp(`${CONTAINER}/Documents/sub`);
    await filesystem.writeFileAtomic(`${CONTAINER}/Documents/a.txt`, "A");
    await filesystem.writeFileAtomic(`${CONTAINER}/Documents/sub/b.txt`, "B");
    await filesystem.mkdirp("/outside");
    await filesystem.symlink("/outside", `${CONTAINER}/Documents/escape`);
    await filesystem.symlink("/outside", `${CONTAINER}/link`);
    const readFrom = (
      appDriver: typeof driver,
      from: string,
      onBytes: (total: number) => void = () => undefined,
      signal: AbortSignal = new AbortController().signal,
    ) =>
      appDriver.appFiles.read(
        simulator,
        { app: APP, archive: "/worker/out.tar", from, onBytes },
        signal,
      );
    const unpacked = async () => {
      const tree = new MemoryFilesystem();
      await tree.mkdirp("/out");
      const file = await filesystem.openFile("/worker/out.tar");
      await new NodeTreeArchive(tree).unpack("/out", file.read(), { links: "refuse", strip: 0 });
      await file.close();
      return tree;
    };

    const totals: number[] = [];
    await readFrom(driver, "Documents/a.txt", (total) => totals.push(total));
    const file = await unpacked();
    expect(await file.readdir("/out")).toEqual(["a.txt"]);
    expect(await file.readFile("/out/a.txt")).toBe("A");
    const whole = (await filesystem.stat("/worker/out.tar")).size;
    expect(totals.at(-1)).toBe(whole);
    expect(totals.length).toBeGreaterThan(1);
    expect(totals[0]).toBeLessThan(whole);

    await filesystem.rm("/worker/out.tar");
    await readFrom(driver, "Documents");
    const folder = await unpacked();
    expect(await folder.readdir("/out")).toEqual(["Documents"]);
    expect((await folder.readdir("/out/Documents")).sort()).toEqual(["a.txt", "sub"]);
    expect(await folder.readFile("/out/Documents/sub/b.txt")).toBe("B");

    await filesystem.rm("/worker/out.tar");
    await expect(readFrom(driver, "Documents/nope.txt")).rejects.toMatchObject({
      code: "UNKNOWN_FILE",
      message: `No Documents/nope.txt in ${APP}`,
    });
    await expect(readFrom(driver, "link/x")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      readFrom(driver, "Documents/a.txt", () => {
        throw new Error("over the limit");
      }),
    ).rejects.toEqual(new Error("over the limit"));

    const stoppedAt: number[] = [];
    const aborting = new AbortController();
    await expect(
      readFrom(
        driver,
        "Documents",
        (total) => {
          stoppedAt.push(total);
          aborting.abort(new Error("lease ended"));
        },
        aborting.signal,
      ),
    ).rejects.toEqual(new Error("lease ended"));
    expect(stoppedAt).toHaveLength(1);

    const unknown = await rig({ result: { code: 2, stderr: "No such app", stdout: "" } });
    await expect(readFrom(unknown.driver, "Documents")).rejects.toMatchObject({
      code: "UNKNOWN_APP",
    });

    const hanging = await rig({ hangs: true });
    const controller = new AbortController();
    const running = readFrom(hanging.driver, "Documents", undefined, controller.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    controller.abort(new Error("lease ended"));
    expect(await running).toEqual(new Error("lease ended"));
  });
});
