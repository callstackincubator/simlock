import {
  type ScreenFeed,
  type ScreenSettings,
  ScreenUnavailableError,
} from "../../driver-api/io/screen/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import {
  CaptureProgramError,
  type CaptureProgramHost,
  startCaptureProgram,
} from "./capture-program.js";

// why: an unreadable fact is absent, so a source can tell "too old" from "not known".
export interface PhoneFacts {
  readonly name?: string;
  readonly osVersion?: string;
  // why: the UDIDs of the other cabled phones with this name; absent when there are none.
  readonly namesakes?: readonly string[];
  // why: the UDIDs of the cabled phones whose names we read; any other phone on USB may be a namesake.
  readonly namedPhones?: readonly string[];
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
export const CANNOT_SERVE_EXIT = 69;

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

const NAMESAKES_SHOWN = 3;

function sameName(name: string, udids: readonly string[]): string {
  const shown = udids.slice(0, NAMESAKES_SHOWN).join(", ");
  const more = udids.length > NAMESAKES_SHOWN ? `, and ${udids.length - NAMESAKES_SHOWN} more` : "";
  const others = udids.length === 1 ? "another connected iPhone is" : "other connected iPhones are";
  return `${others} also named "${name}" (${shown}${more}). macOS identifies an iPhone's USB screen by its name only, so Simlock cannot tell whose screen it would show. Give each iPhone its own name in Settings > General > About > Name, or unplug the others, then open the stream again`;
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
      if (phone.name === undefined) {
        return "the iPhone's name could not be read; ask for the stream again";
      }
      return phone.namesakes === undefined ? undefined : sameName(phone.name, phone.namesakes);
    },
    start: (udid, phone, settings) =>
      startCaptureProgram(
        host,
        {
          args: [
            "--device-name",
            phone.name ?? "",
            "--named-phones",
            (phone.namedPhones ?? []).join(","),
          ],
          command: command ?? "",
        },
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
  const start = ([source, ...rest]: readonly PhoneScreenSource[]): ScreenFeed => {
    if (source === undefined) throw new ScreenUnavailableError(refusal(udid, reasons));
    return passedOn(source.start(udid, phone, settings), (error) => {
      reasons.unshift(`${source.name}: ${errorMessage(error)}.`);
      return start(rest);
    });
  };
  return start(able);
}

// why: the last source's reason comes first, because it is the one a person can usually fix.
function refusal(udid: string, reasons: readonly string[]): string {
  return `This worker cannot stream the iPhone ${udid}. ${[...reasons].reverse().join(" ")}`;
}

// why: only before the first byte: a decoder that has read frames cannot take another source's.
function passedOn(first: ScreenFeed, next: (error: unknown) => ScreenFeed): ScreenFeed {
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
      if (settled || !cannotServe(error)) throw error;
      settled = true;
      const following = next(error);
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
