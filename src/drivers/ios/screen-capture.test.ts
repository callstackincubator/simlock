import { describe, expect, it, vi } from "vitest";

import { ScreenUnavailableError } from "../../driver-api/io/screen/index.js";
import { FakeBytePipeLauncher } from "../../ports/supervision/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import type { PhoneFacts } from "./phone-screen.js";
import { createIosScreenCapture } from "./screen-capture.js";

const settings = { bitrateKbps: 1500, fps: 30, maxDimension: 720 };
const simulator = {
  address: "UDID-1",
  deviceId: "UDID-1",
  driverData: {},
  physical: false,
} as const;
const physical = {
  address: "UDID-1",
  deviceId: "UDID-1",
  driverData: {},
  enrolledApps: [],
  physical: true,
} as const;
const COMMAND = "/opt/simlock/simlock-screen-capture";
const DEVICE_COMMAND = "/opt/simlock/simlock-device-capture";
const USB_COMMAND = "/opt/simlock/simlock-usb-capture";
const PHONE_COMMANDS = { deviceCommand: DEVICE_COMMAND, usbCommand: USB_COMMAND };

async function setup(
  options: {
    deviceCommand?: string;
    usbCommand?: string;
    phoneFacts?: (udid: string) => Promise<PhoneFacts>;
  } = {},
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/opt/simlock");
  await filesystem.writeFileAtomic(COMMAND, "");
  await filesystem.writeFileAtomic(DEVICE_COMMAND, "");
  await filesystem.writeFileAtomic(USB_COMMAND, "");
  const launcher = new FakeBytePipeLauncher();
  const clock = new FakeClock();
  const capture = createIosScreenCapture({
    baseEnvironment: { PATH: "/usr/bin" },
    clock,
    command: COMMAND,
    ...options,
    deviceSet: "/home/.simlock/devices/ios",
    filesystem,
    launcher,
  });
  return { capture, clock, filesystem, launcher };
}

// why: the capture program ignores SIGPIPE, so a frame written after its stdout's reader is gone
// ends the stream through its viewer-gone path; stdin closing first is still the stop that
// unregisters its frame callbacks without a failed write (#1583). This records, for each stdout the
// driver cancels, whether the program had been asked to stop through stdin by then.
function watchStdoutCancel(launcher: FakeBytePipeLauncher): boolean[] {
  const seen: boolean[] = [];
  const start = launcher.start.bind(launcher);
  vi.spyOn(launcher, "start").mockImplementation((command, args, options) => {
    const process = start(command, args, options);
    const reader = process.stdout.getReader();
    const stdout = new ReadableStream<Uint8Array>({
      cancel: async (reason) => {
        seen.push(process.stdinClosed);
        await reader.cancel(reason);
      },
      pull: async (controller) => {
        const step = await reader.read();
        if (step.done) controller.close();
        else controller.enqueue(step.value);
      },
    });
    Object.defineProperty(process, "stdout", { value: stdout });
    return process;
  });
  return seen;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const bytes: number[] = [];
  for await (const chunk of stream) bytes.push(...chunk);
  return bytes;
}

describe("iOS screen capture", () => {
  it("an open whose signal was already stopped starts nothing", async () => {
    const { capture, launcher } = await setup();
    const stopped = new AbortController();
    stopped.abort();
    await expect(capture.open(simulator, settings, stopped.signal)).rejects.toBeInstanceOf(
      ScreenUnavailableError,
    );
    expect(launcher.starts).toEqual([]);
  });

  it("runs the capture program on the device's UDID, inside Simlock's device set, with the stream's settings, and never the device program", async () => {
    const { capture, launcher } = await setup(PHONE_COMMANDS);
    await capture.open(simulator, settings, new AbortController().signal);
    expect(launcher.starts).toEqual([
      {
        args: [
          "UDID-1",
          "--codec",
          "avcc",
          "--fps",
          "30",
          "--bitrate",
          "1500000",
          "--max-dimension",
          "720",
        ],
        command: COMMAND,
        env: { PATH: "/usr/bin", SIMLOCK_IOS_DEVICE_SET: "/home/.simlock/devices/ios" },
      },
    ]);
  });

  it("a physical iPhone starts the device program on its UDID with the stream's settings and without Simlock's device set", async () => {
    const { capture, launcher } = await setup(PHONE_COMMANDS);
    await capture.open(physical, settings, new AbortController().signal);
    expect(launcher.starts).toEqual([
      {
        args: [
          "UDID-1",
          "--codec",
          "avcc",
          "--fps",
          "30",
          "--bitrate",
          "1500000",
          "--max-dimension",
          "720",
        ],
        command: DEVICE_COMMAND,
        env: { PATH: "/usr/bin" },
      },
    ]);
  });

  // why: the whole choice in one table: CoreDevice wherever it can serve the phone, USB where it cannot.
  it.each([
    { facts: { name: "iPhone", osVersion: "27.0" }, runs: DEVICE_COMMAND },
    { facts: { name: "iPhone", osVersion: "28.1.2" }, runs: DEVICE_COMMAND },
    { facts: { name: "iPhone", osVersion: "26.5" }, runs: USB_COMMAND },
    { facts: { name: "iPhone", osVersion: "17.0" }, runs: USB_COMMAND },
    { facts: { name: "iPhone", osVersion: "27.0" }, gone: DEVICE_COMMAND, runs: USB_COMMAND },
    { facts: { name: "iPhone", osVersion: "27.0" }, gone: USB_COMMAND, runs: DEVICE_COMMAND },
    { facts: { name: "iPhone", osVersion: "beta" }, runs: DEVICE_COMMAND },
    { facts: {}, runs: DEVICE_COMMAND },
    { facts: undefined, runs: DEVICE_COMMAND },
  ])("a phone read as $facts, with $gone missing, streams through $runs", async (row) => {
    const { capture, filesystem, launcher } = await setup({
      ...PHONE_COMMANDS,
      phoneFacts: () =>
        row.facts === undefined
          ? Promise.reject(new Error("devicectl failed"))
          : Promise.resolve(row.facts),
    });
    if (row.gone !== undefined) await filesystem.rm(row.gone);
    await capture.open(physical, settings, new AbortController().signal);
    expect(launcher.starts.map((start) => start.command)).toEqual([row.runs]);
  });

  it("the USB program gets the phone's name and the UDIDs of the phones that have one, beside the settings every program gets", async () => {
    const { capture, launcher } = await setup({
      ...PHONE_COMMANDS,
      phoneFacts: () =>
        Promise.resolve({
          name: "Ann's iPhone",
          namedPhones: ["UDID-1", "UDID-2"],
          osVersion: "18.4",
        }),
    });
    await capture.open(physical, settings, new AbortController().signal);
    expect(launcher.starts).toEqual([
      {
        args: [
          "UDID-1",
          "--device-name",
          "Ann's iPhone",
          "--named-phones",
          "UDID-1,UDID-2",
          "--codec",
          "avcc",
          "--fps",
          "30",
          "--bitrate",
          "1500000",
          "--max-dimension",
          "720",
        ],
        command: USB_COMMAND,
        env: { PATH: "/usr/bin" },
      },
    ]);
  });

  it.each([
    {
      facts: { name: "iPhone", osVersion: "26.5" },
      gone: [USB_COMMAND],
      says: [
        "CoreDevice: it needs iOS 27 or later, and UDID-1 runs iOS 26.5.",
        `USB: simlock-usb-capture did not build on this Mac; there is none at ${USB_COMMAND}.`,
      ],
    },
    {
      facts: { name: "iPhone", namesakes: ["UDID-2"], osVersion: "26.5" },
      gone: [],
      says: [
        'UDID-1. USB: another connected iPhone is also named "iPhone" (UDID-2). macOS identifies',
        "Give each iPhone its own name in Settings > General > About > Name, or unplug the others",
      ],
    },
    {
      facts: { name: "iPhone", namesakes: ["B", "C", "D", "E", "F"], osVersion: "26.5" },
      gone: [],
      says: ['other connected iPhones are also named "iPhone" (B, C, D, and 2 more)'],
    },
    {
      facts: { osVersion: "26.5" },
      gone: [],
      says: ["USB: the iPhone's name could not be read; ask for the stream again."],
    },
    {
      facts: { name: "iPhone", osVersion: "27.0" },
      gone: [DEVICE_COMMAND, USB_COMMAND],
      says: [
        `CoreDevice: simlock-device-capture did not build on this Mac (it needs Xcode 27 or later, CoreDevice 642 or later); there is none at ${DEVICE_COMMAND}.`,
      ],
    },
  ])("a phone no source can serve is refused with every source's reason: $says", async (row) => {
    const { capture, filesystem, launcher } = await setup({
      ...PHONE_COMMANDS,
      phoneFacts: () => Promise.resolve(row.facts),
    });
    for (const command of row.gone) await filesystem.rm(command);
    const refusal = await capture
      .open(physical, settings, new AbortController().signal)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ScreenUnavailableError);
    for (const reason of row.says) expect(String(refusal)).toContain(reason);
    expect(launcher.starts).toEqual([]);
    await expect(
      capture.open(simulator, settings, new AbortController().signal),
    ).resolves.toBeDefined();
  });

  describe("a phone whose CoreDevice program ends", () => {
    async function openedPhone(namesakes?: readonly string[]) {
      const made = await setup({
        ...PHONE_COMMANDS,
        phoneFacts: () =>
          Promise.resolve({
            name: "iPhone",
            osVersion: "27.0",
            ...(namesakes === undefined ? {} : { namesakes }),
          }),
      });
      const feed = await made.capture.open(physical, settings, new AbortController().signal);
      return { ...made, feed };
    }
    const commands = (launcher: FakeBytePipeLauncher) =>
      launcher.starts.map((start) => start.command);

    it("with exit 69 before its first frame goes on over USB in the same stream, and its close stops the USB program", async () => {
      const { feed, launcher } = await openedPhone();
      const reader = feed.body.getReader();
      const first = reader.read();
      launcher.last.exit({ code: 69, signal: null });
      await vi.waitFor(() => expect(commands(launcher)).toEqual([DEVICE_COMMAND, USB_COMMAND]));
      launcher.last.write(new Uint8Array([7]));
      expect((await first).value).toEqual(new Uint8Array([7]));
      await feed.close();
      expect(launcher.last.stdinClosed).toBe(true);
    });

    it("with exit 69, and another iPhone of the same name, says both and starts nothing more", async () => {
      const { feed, launcher } = await openedPhone(["UDID-2"]);
      launcher.last.stderr("this Mac has CoreDevice 641.9");
      launcher.last.exit({ code: 69, signal: null });
      const ended = await readAll(feed.body).catch((error: unknown) => String(error));
      expect(ended).toContain('also named "iPhone" (UDID-2)');
      expect(ended).toContain("this Mac has CoreDevice 641.9");
      expect(commands(launcher)).toEqual([DEVICE_COMMAND]);
    });

    it.each([
      { claim: "exit 1 before a frame", code: 1, frames: [] },
      { claim: "exit 69 after a frame", code: 69, frames: [1] },
    ])("with $claim fails the stream and never starts USB", async ({ code, frames }) => {
      const { feed, launcher } = await openedPhone();
      if (frames.length > 0) launcher.last.write(new Uint8Array(frames));
      launcher.last.stderr("why it ended");
      launcher.last.exit({ code, signal: null });
      await expect(readAll(feed.body)).rejects.toThrow(
        `exited with code ${String(code)}: why it ended`,
      );
      expect(commands(launcher)).toEqual([DEVICE_COMMAND]);
    });

    it("with exit 69 after the viewer closed starts nothing more", async () => {
      const { feed, launcher } = await openedPhone();
      launcher.last.exitOnStdinClose = false;
      const closing = feed.close();
      launcher.last.exit({ code: 69, signal: null });
      await closing;
      await expect(readAll(feed.body)).rejects.toThrow("exited with code 69");
      expect(commands(launcher)).toEqual([DEVICE_COMMAND]);
    });
  });

  it("a simulator open never asks about a phone", async () => {
    let asked = 0;
    const { capture, launcher } = await setup({
      deviceCommand: DEVICE_COMMAND,
      phoneFacts: () => {
        asked += 1;
        return Promise.resolve({});
      },
    });
    await capture.open(simulator, settings, new AbortController().signal);
    expect(asked).toBe(0);
    expect(launcher.starts.map((start) => start.command)).toEqual([COMMAND]);
  });

  it("a stop while the phone is read starts nothing", async () => {
    let release: (facts: PhoneFacts) => void = () => undefined;
    let asking = false;
    const { capture, launcher } = await setup({
      deviceCommand: DEVICE_COMMAND,
      phoneFacts: () =>
        new Promise<PhoneFacts>((resolve) => {
          asking = true;
          release = resolve;
        }),
    });
    const stop = new AbortController();
    const open = capture.open(physical, settings, stop.signal);
    void open.catch(() => undefined);
    await vi.waitFor(() => expect(asking).toBe(true));
    stop.abort();
    release({ osVersion: "27.0" });
    await expect(open).rejects.toBeInstanceOf(ScreenUnavailableError);
    expect(launcher.starts).toEqual([]);
  });

  it("starts no program with the daemon's own SIMLOCK_COREDEVICE_INFO_PLIST or SIMLOCK_USB_CAPTURE_OWN_IDENTITY", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/opt/simlock");
    await filesystem.writeFileAtomic(COMMAND, "");
    await filesystem.writeFileAtomic(DEVICE_COMMAND, "");
    const launcher = new FakeBytePipeLauncher();
    const capture = createIosScreenCapture({
      baseEnvironment: {
        PATH: "/usr/bin",
        SIMLOCK_COREDEVICE_INFO_PLIST: "/tmp/another-coredevice.plist",
        SIMLOCK_USB_CAPTURE_OWN_IDENTITY: "1",
      },
      clock: new FakeClock(),
      command: COMMAND,
      deviceCommand: DEVICE_COMMAND,
      deviceSet: "/home/.simlock/devices/ios",
      filesystem,
      launcher,
    });
    await capture.open(simulator, settings, new AbortController().signal);
    await capture.open(physical, settings, new AbortController().signal);
    expect(launcher.starts.map((start) => start.env)).toEqual([
      { PATH: "/usr/bin", SIMLOCK_IOS_DEVICE_SET: "/home/.simlock/devices/ios" },
      { PATH: "/usr/bin" },
    ]);
  });

  // why: `deviceCommand` is optional on the options a host builds, so the refusal has a wording of its
  // own for a worker that was never given a device program at all — which is not the same claim as a
  // program that did not build, and is the only thing standing between a physical open and a spawn of
  // the empty string.
  it("refuses a physical open when the worker was given no phone program at all, and a simulator open still works", async () => {
    const { capture, launcher } = await setup();
    await expect(
      capture.open(physical, settings, new AbortController().signal),
    ).rejects.toBeInstanceOf(ScreenUnavailableError);
    await expect(capture.open(physical, settings, new AbortController().signal)).rejects.toThrow(
      "USB: this worker was not given simlock-usb-capture. CoreDevice: this worker was not given simlock-device-capture.",
    );
    expect(launcher.starts).toEqual([]);
    await expect(
      capture.open(simulator, settings, new AbortController().signal),
    ).resolves.toBeDefined();
    expect(await capture.unavailable()).toBeUndefined();
  });

  it("reports streaming available when only the device program is missing", async () => {
    const { capture, filesystem } = await setup(PHONE_COMMANDS);
    await filesystem.rm(DEVICE_COMMAND);
    expect(await capture.unavailable()).toBeUndefined();
  });

  it("refuses as unavailable, and says why, when the capture program is not installed", async () => {
    const { capture, filesystem, launcher } = await setup();
    await filesystem.rm(COMMAND);
    expect(await capture.unavailable()).toBe(`No screen capture program at ${COMMAND}`);
    await expect(
      capture.open(simulator, settings, new AbortController().signal),
    ).rejects.toBeInstanceOf(ScreenUnavailableError);
    expect(launcher.starts).toEqual([]);
  });

  it("hands out the program's stdout byte for byte and ends cleanly when it exits 0", async () => {
    const { capture, launcher } = await setup();
    const feed = await capture.open(simulator, settings, new AbortController().signal);
    launcher.last.write(new Uint8Array([1, 2, 3]));
    launcher.last.exit({ code: 0, signal: null });
    expect(await readAll(feed.body)).toEqual([1, 2, 3]);
  });

  it("fails the body with the program's last log line when it dies mid-picture", async () => {
    const { capture, launcher } = await setup();
    const feed = await capture.open(simulator, settings, new AbortController().signal);
    launcher.last.stderr("Device UDID-1 shut down");
    launcher.last.exit({ code: 3, signal: null });
    await expect(readAll(feed.body)).rejects.toThrow(
      "The screen capture program exited with code 3: Device UDID-1 shut down",
    );
  });

  it("close stops the program through stdin and resolves once it has exited", async () => {
    const { capture, launcher } = await setup();
    const feed = await capture.open(simulator, settings, new AbortController().signal);
    launcher.last.exitOnStdinClose = false;
    let closed = false;
    const closing = feed.close().then(() => (closed = true));
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(launcher.last.stdinClosed).toBe(true);
    expect(closed).toBe(false);
    launcher.last.exit({ code: 0, signal: null });
    await closing;
    expect(launcher.last.kills).toEqual([]);
  });

  it("close kills a program that ignores its closed stdin once the grace runs out", async () => {
    const { capture, clock, launcher } = await setup();
    const feed = await capture.open(simulator, settings, new AbortController().signal);
    launcher.last.exitOnStdinClose = false;
    const closed = feed.close();
    await Promise.resolve();
    clock.advance(1_999);
    await Promise.resolve();
    expect(launcher.last.kills).toEqual([]);
    clock.advance(1);
    await closed;
    expect(launcher.last.kills).toEqual(["SIGKILL"]);
  });

  it("cancelling the body stops the program through stdin before letting go of its stdout, and a second close does not stop it again", async () => {
    const { capture, launcher } = await setup();
    const stdinClosedWhenStdoutCancelled = watchStdoutCancel(launcher);
    const feed = await capture.open(simulator, settings, new AbortController().signal);
    await feed.body.cancel();
    await feed.close();
    expect(stdinClosedWhenStdoutCancelled).not.toContain(false);
    expect(launcher.last.stdinCloses).toBe(1);
    expect(launcher.last.kills).toEqual([]);
    expect(launcher.processes).toHaveLength(1);
  });
});
