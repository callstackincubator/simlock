import {
  type ScreenFeed,
  type ScreenSettings,
  ScreenUnavailableError,
} from "../../driver-api/io/screen/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import {
  CaptureProgramError,
  type CaptureProgramHost,
  startCaptureProgram,
} from "./capture-program.js";

// why: an unreadable fact is absent, so a source can tell "too old" from "not known".
export interface PhoneFacts {
  readonly name?: string;
  readonly osVersion?: string;
}

export interface PhoneScreenSource {
  readonly name: string;
  // why: asked before anything starts; a reason sends the phone to the next source.
  refusal(udid: string, phone: PhoneFacts): Promise<string | undefined>;
  start(udid: string, phone: PhoneFacts, settings: ScreenSettings): ScreenFeed;
}

const MIN_CORE_DEVICE_OS_MAJOR = 27;
// why: the CoreDevice program's exit for a Mac whose CoreDevice is too old, before it touches the
// phone. Only the program can read that version, so the router learns it from the exit.
const CANNOT_SERVE_EXIT = 69;

export function coreDeviceSource(
  host: CaptureProgramHost,
  filesystem: Filesystem,
  command: string | undefined,
): PhoneScreenSource {
  return {
    name: "CoreDevice",
    refusal: (udid, phone) => coreDeviceRefusal(filesystem, command, udid, phone),
    start: (udid, _phone, settings) =>
      startCaptureProgram(host, { command: command ?? "" }, udid, settings),
  };
}

export async function coreDeviceRefusal(
  filesystem: Filesystem,
  command: string | undefined,
  udid: string,
  phone: PhoneFacts,
): Promise<string | undefined> {
  if (command === undefined) return "this worker was not given simlock-device-capture";
  if (await missing(filesystem, command)) {
    return `simlock-device-capture did not build on this Mac (it needs Xcode 27 or later, CoreDevice 642 or later); there is none at ${command}`;
  }
  return tooOld(phone.osVersion)
    ? `it needs iOS 27 or later, and ${udid} runs iOS ${phone.osVersion ?? ""}`
    : undefined;
}

export function usbSource(
  host: CaptureProgramHost,
  filesystem: Filesystem,
  command: string | undefined,
): PhoneScreenSource {
  return {
    name: "USB",
    refusal: async (_udid, phone) => {
      if (command === undefined) return "this worker was not given simlock-usb-capture";
      if (await missing(filesystem, command)) {
        return `simlock-usb-capture did not build on this Mac; there is none at ${command}`;
      }
      // why: macOS names a phone's USB screen by the phone's name only, never by its UDID.
      return phone.name === undefined
        ? "the iPhone's name could not be read; ask for the stream again"
        : undefined;
    },
    start: (udid, phone, settings) =>
      startCaptureProgram(
        host,
        { args: ["--device-name", phone.name ?? ""], command: command ?? "" },
        udid,
        settings,
      ),
  };
}

// why: a source that learns only once it runs that this Mac cannot serve it passes the phone on; any
// other failure is the viewer's to see, so a source that breaks is never hidden by the next one.
export async function openPhoneScreen(
  sources: readonly PhoneScreenSource[],
  udid: string,
  readPhone: () => Promise<PhoneFacts>,
  settings: ScreenSettings,
  signal: AbortSignal,
): Promise<ScreenFeed> {
  const phone = await readPhone().catch((): PhoneFacts => ({}));
  const able: PhoneScreenSource[] = [];
  const reasons: string[] = [];
  for (const source of sources) {
    const reason = await source.refusal(udid, phone);
    if (reason === undefined) able.push(source);
    else reasons.push(`${source.name}: ${reason}.`);
  }
  if (signal.aborted) throw new ScreenUnavailableError("The capture was stopped before it started");
  const start = ([source, ...rest]: readonly PhoneScreenSource[]): ScreenFeed | undefined => {
    if (source === undefined) return undefined;
    const feed = source.start(udid, phone, settings);
    return rest.length === 0 ? feed : passedOn(feed, () => start(rest));
  };
  const feed = start(able);
  if (feed === undefined) {
    throw new ScreenUnavailableError(
      `This worker cannot stream the iPhone ${udid}. ${reasons.join(" ")}`,
    );
  }
  return feed;
}

// why: only before the first byte: a decoder that has read frames cannot take another source's.
function passedOn(first: ScreenFeed, next: () => ScreenFeed | undefined): ScreenFeed {
  let feed = first;
  let reader = first.body.getReader();
  let settled = false;
  const close = (): Promise<void> => {
    settled = true;
    return feed.close();
  };
  const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    try {
      const step = await reader.read();
      settled = true;
      return step;
    } catch (error) {
      const following = settled || !cannotServe(error) ? undefined : next();
      if (following === undefined) throw error;
      settled = true;
      feed = following;
      reader = following.body.getReader();
      return reader.read();
    }
  };
  return {
    body: new ReadableStream<Uint8Array>({
      cancel: async (reason) => {
        await close();
        await reader.cancel(reason).catch(() => undefined);
      },
      pull: async (controller) => {
        const step = await read();
        if (step.done) controller.close();
        else controller.enqueue(step.value);
      },
    }),
    close,
  };
}

function cannotServe(error: unknown): boolean {
  return error instanceof CaptureProgramError && error.exitCode === CANNOT_SERVE_EXIT;
}

// why: a version that is missing or does not parse is no evidence the iPhone is too old, so CoreDevice
// is tried and its program's own error decides.
function tooOld(version: string | undefined): boolean {
  const major = version === undefined ? undefined : /^(\d+)/.exec(version)?.[1];
  return major !== undefined && Number(major) < MIN_CORE_DEVICE_OS_MAJOR;
}

// why: only a command that spells a path can be checked before spawn; a bare program name is resolved
// by the OS, and a failure there is reported with the spawn's own words.
export async function missing(filesystem: Filesystem, command: string): Promise<boolean> {
  return command.includes("/") && !(await filesystem.exists(command));
}
