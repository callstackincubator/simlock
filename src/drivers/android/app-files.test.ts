import { describe, expect, it, vi } from "vitest";

import { AppFilesError } from "../../driver-api/io/app-files/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../../ports/logging/index.js";
import { FakeTcpProbe } from "../../ports/tcp/index.js";
import type { ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { promiseState } from "../../test-support/promise-state.js";
import {
  androidFilesystem,
  binaries,
  createDriver,
  EmulatorExitingRunner,
  PHYSICAL_DEVICE,
} from "./testing.js";

const APP = "com.acme.app";
const FOLDER = "/data/local/tmp/simlock-app-files";
const ARCHIVE = "/worker/archive.tar";
const emulator = {
  address: "emulator-5586",
  deviceId: "simlock_one",
  driverData: { avdName: "simlock_one", configHash: "h", port: 5586, serial: "emulator-5586" },
  physical: false,
} as const;
const ok = { code: 0, stderr: "", stdout: "" };
const adb = (...args: string[]) => ({
  args: ["-P", "5038", "-s", "emulator-5586", ...args],
  command: binaries.adb,
});

async function rig(
  steps: ScriptedProcessExpectation[],
  size = 4096,
  options: Parameters<typeof createDriver>[2] = {},
) {
  const filesystem = await androidFilesystem();
  await filesystem.mkdirp("/worker");
  await filesystem.writeFileAtomic(ARCHIVE, "x".repeat(size));
  const runner = new EmulatorExitingRunner(steps);
  const driver = await createDriver(filesystem, runner, options);
  const write = (
    to: string,
    signal = new AbortController().signal,
    device: Parameters<typeof driver.appFiles.write>[0] = emulator,
  ) => driver.appFiles.write(device, { app: APP, archive: ARCHIVE, to }, signal);
  return { runner, write };
}

const probe = { match: adb("shell", "run-as", APP, "sh", "-c", ":"), result: ok };
const prepare = {
  match: adb("shell", `rm -rf '${FOLDER}' && mkdir -p '${FOLDER}' && chmod 755 '${FOLDER}'`),
  result: ok,
};
const push = { match: adb("push", ARCHIVE, `${FOLDER}/archive.tar`), result: ok };
const readable = { match: adb("shell", "chmod", "644", `${FOLDER}/archive.tar`), result: ok };
const extract = (to: string) => ({
  match: adb(
    "shell",
    "run-as",
    APP,
    "sh",
    "-c",
    `'umask 022; mkdir -p '"'"'${to}'"'"' && cd '"'"'${to}'"'"' && tar -x -f '"'"'${FOLDER}/archive.tar'"'"''`,
  ),
  result: ok,
});
const cleanup = { match: adb("shell", `rm -rf '${FOLDER}'`), result: ok };

describe("the Android driver's copy into an app", () => {
  it("pushes the archive to the shared folder, extracts it as the app into the path, removes the folder after a failure, a timeout, an abort and a removal that fails, quotes a path with a space and a quote, makes the folder and pushes nothing for an empty archive, refuses a package that is no application as an unknown app, logs a removal that fails, refuses an unknown app, a build that is not debuggable, an adb failure, an emulator with no serial and a phone behind a closed gate, takes a phone, and runs copies on one device one after the other and on two devices together", async () => {
    const copied = await rig([probe, prepare, push, readable, extract("Documents/x"), cleanup]);
    await copied.write("Documents/x");
    expect(copied.runner.calls.map((call) => call.args.at(-1))).toContain(`rm -rf '${FOLDER}'`);

    expect(copied.runner.calls[4]?.options.timeoutMs).toBe(300_000);

    const empty = await rig(
      [
        probe,
        prepare,
        {
          match: adb(
            "shell",
            "run-as",
            APP,
            "sh",
            "-c",
            `'umask 022; mkdir -p '"'"'Documents'"'"''`,
          ),
          result: ok,
        },
        cleanup,
      ],
      1024,
    );
    await empty.write("Documents");
    expect(empty.runner.calls.map((call) => call.args.includes("push"))).toEqual([
      false,
      false,
      false,
      false,
    ]);

    const refusals: [string, ScriptedProcessExpectation[], string, string][] = [
      [
        "an unknown app",
        [{ ...probe, result: { code: 1, stderr: `run-as: unknown package: ${APP}`, stdout: "" } }],
        "UNKNOWN_APP",
        "",
      ],
      [
        "a package that is no application",
        [
          {
            ...probe,
            result: { code: 1, stderr: `run-as: package not an application: ${APP}`, stdout: "" },
          },
        ],
        "UNKNOWN_APP",
        "",
      ],
      [
        "a build that is not debuggable",
        [
          {
            ...probe,
            result: { code: 1, stderr: `run-as: package not debuggable: ${APP}`, stdout: "" },
          },
        ],
        "APP_FILES_FAILED",
        "not debuggable",
      ],
      [
        "a failed extract, which still removes the folder",
        [
          probe,
          prepare,
          push,
          readable,
          { ...extract("."), result: { code: 1, stderr: "tar: bad archive", stdout: "" } },
          cleanup,
        ],
        "APP_FILES_FAILED",
        "bad archive",
      ],
    ];
    for (const [claim, steps, code, message] of refusals) {
      const run = await rig(steps);
      const failure = await run.write(".").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, claim).toBeInstanceOf(AppFilesError);
      expect((failure as AppFilesError).code, claim).toBe(code);
      expect((failure as AppFilesError).message, claim).toContain(message);
    }
    expect(refusals).toHaveLength(4);

    const quoted = await rig([
      probe,
      prepare,
      push,
      readable,
      {
        match: adb(
          "shell",
          "run-as",
          APP,
          "sh",
          "-c",
          `'umask 022; mkdir -p '"'"'my dir/it'"'"'"'"'"'"'"'"'s'"'"' && cd '"'"'my dir/it'"'"'"'"'"'"'"'"'s'"'"' && tar -x -f '"'"'${FOLDER}/archive.tar'"'"''`,
        ),
        result: ok,
      },
      cleanup,
    ]);
    await quoted.write("my dir/it's");
    expect(quoted.runner.calls).toHaveLength(6);

    const sink = new MemoryLogSink();
    const unremovable = await rig(
      [
        probe,
        prepare,
        push,
        readable,
        extract("."),
        { ...cleanup, result: { code: 1, stderr: "device offline", stdout: "" } },
      ],
      4096,
      { logger: new JsonLinesLogger({ clock: new FakeClock(), sink }) },
    );
    await unremovable.write(".");
    expect(unremovable.runner.calls).toHaveLength(6);
    expect(
      sink.records.filter((record) => record.level === "warn").map((record) => record.fields),
    ).toEqual([{ deviceId: "simlock_one", stderr: "device offline" }]);

    const unrunnable = await rig([probe, prepare, push, readable, extract(".")]);
    await unrunnable.write(".");
    expect(unrunnable.runner.calls.at(-1)?.args.at(-1)).toBe(`rm -rf '${FOLDER}'`);

    const slow = await rig([
      probe,
      prepare,
      {
        ...push,
        result: { code: null, endedBy: "timeout", signal: "SIGKILL", stderr: "", stdout: "" },
      },
      cleanup,
    ]);
    const timedOut = await slow.write(".").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((timedOut as AppFilesError).code).toBe("APP_FILES_FAILED");
    expect((timedOut as AppFilesError).message).toContain("adb push: timed out");
    expect(slow.runner.calls.at(-1)?.args.at(-1)).toBe(`rm -rf '${FOLDER}'`);
    expect(slow.runner.calls[2]?.options.timeoutMs).toBe(300_000);

    const hanging = await rig([probe, prepare, { ...push, hangs: true }, cleanup]);
    const controller = new AbortController();
    const aborted = hanging.write(".", controller.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(hanging.runner.calls).toHaveLength(3));
    controller.abort(new Error("lease ended"));
    expect(await aborted).toEqual(new Error("lease ended"));
    expect(hanging.runner.calls.at(-1)?.args.at(-1)).toBe(`rm -rf '${FOLDER}'`);

    const noSerial = await rig([]);
    await expect(
      noSerial.write(".", undefined, {
        ...emulator,
        driverData: { ...emulator.driverData, serial: "" },
      }),
    ).rejects.toThrow("the emulator is not running");
    expect(noSerial.runner.calls).toHaveLength(0);

    const phoneAdb = (...args: string[]) => ({
      args: ["-P", "5037", "-s", PHYSICAL_DEVICE.address, ...args],
      command: binaries.adb,
    });
    const version = {
      match: { args: ["version"], command: binaries.adb },
      result: { code: 0, stderr: "", stdout: "Android Debug Bridge version 1.0.41\n" },
    };
    const openProbe = new FakeTcpProbe([5038, 5037]);
    openProbe.replyWith("OKAY00040029");
    const phone = await rig(
      [
        version,
        { match: phoneAdb("shell", "run-as", APP, "sh", "-c", ":"), result: ok },
        {
          match: phoneAdb(
            "shell",
            `rm -rf '${FOLDER}' && mkdir -p '${FOLDER}' && chmod 755 '${FOLDER}'`,
          ),
          result: ok,
        },
        { match: phoneAdb("push", ARCHIVE, `${FOLDER}/archive.tar`), result: ok },
        { match: phoneAdb("shell", "chmod", "644", `${FOLDER}/archive.tar`), result: ok },
        {
          match: phoneAdb(
            "shell",
            "run-as",
            APP,
            "sh",
            "-c",
            `'umask 022; mkdir -p '"'"'.'"'"' && cd '"'"'.'"'"' && tar -x -f '"'"'${FOLDER}/archive.tar'"'"''`,
          ),
          result: ok,
        },
        { match: phoneAdb("shell", `rm -rf '${FOLDER}'`), result: ok },
      ],
      4096,
      { tcpProbe: openProbe },
    );
    await phone.write(".", undefined, PHYSICAL_DEVICE);
    expect(phone.runner.calls.filter((call) => call.args.includes("-s"))).toHaveLength(6);

    const closedProbe = new FakeTcpProbe([5038, 5037]);
    closedProbe.replyWith("OKAY00040028");
    const closed = await rig([version], 4096, { tcpProbe: closedProbe });
    await expect(closed.write(".", undefined, PHYSICAL_DEVICE)).rejects.toThrow();
    expect(closed.runner.calls.filter((call) => call.args.includes("-s"))).toHaveLength(0);

    const full = [probe, prepare, push, readable, extract("."), cleanup];
    const queue = await rig([probe, prepare, { ...push, hangs: true }, cleanup, ...full]);
    const stop = new AbortController();
    const early = queue.write(".", stop.signal).catch(() => undefined);
    await vi.waitFor(() => expect(queue.runner.calls).toHaveLength(3));
    const late = queue.write(".");
    stop.abort(new Error("lease ended"));
    await early;
    await late;
    const remote = `${FOLDER}/archive.tar`;
    const prepared = `rm -rf '${FOLDER}' && mkdir -p '${FOLDER}' && chmod 755 '${FOLDER}'`;
    const extracted = `'umask 022; mkdir -p '"'"'.'"'"' && cd '"'"'.'"'"' && tar -x -f '"'"'${remote}'"'"''`;
    const cleaned = `rm -rf '${FOLDER}'`;
    expect(queue.runner.calls.map((call) => call.args.at(-1))).toEqual([
      ":",
      prepared,
      remote,
      cleaned,
      ":",
      prepared,
      remote,
      remote,
      extracted,
      cleaned,
    ]);

    const onSecond = [probe, prepare, push, readable, extract("."), cleanup].map((step) => ({
      ...step,
      match: {
        ...step.match,
        args: ["-P", "5038", "-s", "emulator-5588", ...step.match.args.slice(4)],
      },
    }));
    const together = await rig([probe, prepare, { ...push, hangs: true }, ...onSecond, cleanup]);
    const hold = new AbortController();
    const stuck = together.write(".", hold.signal).catch(() => undefined);
    await vi.waitFor(() => expect(together.runner.calls).toHaveLength(3));
    const other = together.write(".", undefined, {
      ...emulator,
      address: "emulator-5588",
      deviceId: "simlock_two",
      driverData: {
        ...emulator.driverData,
        avdName: "simlock_two",
        port: 5588,
        serial: "emulator-5588",
      },
    });
    const finished = promiseState(other);
    await vi.waitFor(() => expect(finished.state).toBe("fulfilled"));
    expect(promiseState(stuck).state).toBe("pending");
    hold.abort(new Error("lease ended"));
    await stuck;
  });
});

describe("the Android driver's copy out of an app", () => {
  const OUT = "/worker/out.tar";
  const remote = `${FOLDER}/app.tar`;
  const prepared = { match: adb("shell", `rm -rf '${FOLDER}' && mkdir '${FOLDER}'`), result: ok };
  const exists = (from: string, code = 0) => ({
    match: adb("shell", `run-as ${APP} sh -c 'test -e "$0" || exit 44' ${from}`),
    result: { code, stderr: "", stdout: "" },
  });
  const archiveStep = (arguments_: string, result = ok) => ({
    match: adb("shell", `run-as ${APP} tar -c -C ${arguments_} > ${remote}`),
    result,
  });
  const size = (stdout: string) => ({
    match: adb("shell", `stat -c %s ${remote}`),
    result: { code: 0, stderr: "", stdout },
  });
  const fetched = { match: adb("pull", remote, OUT), result: ok };

  async function readRig(steps: ScriptedProcessExpectation[]) {
    const filesystem = await androidFilesystem();
    await filesystem.mkdirp("/worker");
    const runner = new EmulatorExitingRunner(steps);
    const driver = await createDriver(filesystem, runner, {});
    const read = (
      from: string,
      onBytes: (total: number) => void = () => undefined,
      signal = new AbortController().signal,
    ) => driver.appFiles.read(emulator, { app: APP, archive: OUT, from, onBytes }, signal);
    return { read, runner };
  }

  it("archives the path as the app into the shared folder, tells its size, fetches it with adb pull and removes the folder after each end, quotes a path with a space and a quote, takes a top-level path, and refuses a path that is not there or a test that fails, an unknown app, a build that is not debuggable, a tar that fails, a size that is no number, a size the caller does not admit (nothing is fetched) and an adb pull that fails, runs one copy on a device after another, and ends with an aborted signal's reason", async () => {
    const told: number[] = [];
    const file = await readRig([
      probe,
      exists("'files/a.txt'"),
      prepared,
      archiveStep("'files' 'a.txt'"),
      size("20007424\n"),
      fetched,
      cleanup,
    ]);
    await file.read("files/a.txt", (total) => told.push(total));
    expect(told).toEqual([20_007_424]);
    expect(file.runner.calls.map((call) => call.args.at(-1))).toEqual([
      ":",
      `run-as ${APP} sh -c 'test -e "$0" || exit 44' 'files/a.txt'`,
      `rm -rf '${FOLDER}' && mkdir '${FOLDER}'`,
      `run-as ${APP} tar -c -C 'files' 'a.txt' > ${remote}`,
      `stat -c %s ${remote}`,
      OUT,
      `rm -rf '${FOLDER}'`,
    ]);
    expect(file.runner.calls.map((call) => call.options.timeoutMs)).toEqual([
      30_000, 30_000, 30_000, 300_000, 30_000, 300_000, 30_000,
    ]);

    const top = await readRig([
      probe,
      exists("'Documents'"),
      prepared,
      archiveStep("'.' 'Documents'"),
      size("1024"),
      fetched,
      cleanup,
    ]);
    await top.read("Documents");
    expect(top.runner.calls).toHaveLength(7);

    const quoted = `'my dir/it'"'"'s'`;
    const odd = await readRig([
      probe,
      exists(quoted),
      prepared,
      archiveStep(`'my dir' 'it'"'"'s'`),
      size("1024"),
      fetched,
      cleanup,
    ]);
    await odd.read("my dir/it's");
    expect(odd.runner.calls).toHaveLength(7);

    const failure = async (
      steps: ScriptedProcessExpectation[],
      onBytes?: (total: number) => void,
    ) => {
      const run = await readRig(steps);
      const error = await run.read("files/a.txt", onBytes).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      return { error, run };
    };
    const cleaned = (run: { runner: { calls: { args: readonly string[] }[] } }) =>
      run.runner.calls.at(-1)?.args.at(-1) === `rm -rf '${FOLDER}'`;

    const missing = await failure([probe, exists("'files/a.txt'", 44)]);
    expect(missing.error).toMatchObject({
      code: "UNKNOWN_FILE",
      message: `No files/a.txt in ${APP}`,
    });
    expect(missing.run.runner.calls).toHaveLength(2);
    const unreadable = await failure([probe, exists("'files/a.txt'", 1)]);
    expect(unreadable.error).toMatchObject({ code: "APP_FILES_FAILED" });
    expect(unreadable.run.runner.calls).toHaveLength(2);
    for (const [said, code] of [
      [`run-as: unknown package: ${APP}`, "UNKNOWN_APP"],
      [`run-as: package not an application: ${APP}`, "UNKNOWN_APP"],
      [`run-as: package not debuggable: ${APP}`, "APP_FILES_FAILED"],
    ] as const) {
      const refused = await failure([{ ...probe, result: { code: 1, stderr: said, stdout: "" } }]);
      expect(refused.error).toBeInstanceOf(AppFilesError);
      expect(refused.error).toMatchObject({ code });
    }
    const steps = [probe, exists("'files/a.txt'"), prepared, archiveStep("'files' 'a.txt'")];
    const cut = await failure([
      ...steps.slice(0, 3),
      archiveStep("'files' 'a.txt'", { code: 1, stderr: "tar: short write", stdout: "" }),
      cleanup,
    ]);
    expect(cut.error).toMatchObject({ code: "APP_FILES_FAILED" });
    expect((cut.error as Error).message).toContain("short write");
    expect(cleaned(cut.run)).toBe(true);
    const nan = await failure([...steps, size("many\n"), cleanup]);
    expect(nan.error).toMatchObject({ code: "APP_FILES_FAILED" });
    expect(cleaned(nan.run)).toBe(true);
    const over = await failure([...steps, size("5000"), fetched, cleanup], () => {
      throw new Error("over the limit");
    });
    expect(over.error).toEqual(new Error("over the limit"));
    expect(over.run.runner.calls.some((call) => call.args.includes("pull"))).toBe(false);
    expect(cleaned(over.run)).toBe(true);
    const pullFails = await failure([
      ...steps,
      size("5000"),
      { ...fetched, result: { code: 1, stderr: "device offline", stdout: "" } },
      cleanup,
    ]);
    expect(pullFails.error).toMatchObject({ code: "APP_FILES_FAILED" });
    expect((pullFails.error as Error).message).toContain("device offline");
    expect(cleaned(pullFails.run)).toBe(true);

    const once = [
      probe,
      exists("'files/a.txt'"),
      prepared,
      archiveStep("'files' 'a.txt'"),
      size("1024"),
      fetched,
      cleanup,
    ];
    const queue = await readRig([
      ...once.slice(0, 3),
      { ...once[3], hangs: true } as ScriptedProcessExpectation,
      cleanup,
      ...once,
    ]);
    const stop = new AbortController();
    const early = queue.read("files/a.txt", undefined, stop.signal).catch(() => undefined);
    await vi.waitFor(() => expect(queue.runner.calls).toHaveLength(4));
    const late = queue.read("files/a.txt");
    stop.abort(new Error("lease ended"));
    await early;
    await late;
    expect(queue.runner.calls.map((call) => call.args.at(-1))).toEqual([
      ":",
      `run-as ${APP} sh -c 'test -e "$0" || exit 44' 'files/a.txt'`,
      `rm -rf '${FOLDER}' && mkdir '${FOLDER}'`,
      `run-as ${APP} tar -c -C 'files' 'a.txt' > ${remote}`,
      `rm -rf '${FOLDER}'`,
      ":",
      `run-as ${APP} sh -c 'test -e "$0" || exit 44' 'files/a.txt'`,
      `rm -rf '${FOLDER}' && mkdir '${FOLDER}'`,
      `run-as ${APP} tar -c -C 'files' 'a.txt' > ${remote}`,
      `stat -c %s ${remote}`,
      OUT,
      `rm -rf '${FOLDER}'`,
    ]);

    const hanging = await readRig([
      probe,
      exists("'files/a.txt'"),
      prepared,
      { ...archiveStep("'files' 'a.txt'"), hangs: true },
      cleanup,
    ]);
    const controller = new AbortController();
    const aborted = hanging.read("files/a.txt", undefined, controller.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(hanging.runner.calls).toHaveLength(4));
    controller.abort(new Error("lease ended"));
    expect(await aborted).toEqual(new Error("lease ended"));
    expect(cleaned(hanging)).toBe(true);
  });
});
