import { isPhysicalDriverDevice } from "../../driver-api/index.js";
import { type ScreenCapture, ScreenUnavailableError } from "../../driver-api/io/screen/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import { type CaptureProgramHost, startCaptureProgram } from "./capture-program.js";
import {
  coreDeviceSource,
  missing,
  openPhoneScreen,
  type PhoneFacts,
  usbSource,
} from "./phone-screen.js";

export interface IosScreenCaptureOptions extends CaptureProgramHost {
  readonly command: string;
  // why: a physical iPhone streams through `simlock-device-capture`, or through `simlock-usb-capture`
  // where that one cannot serve it. Both options are set even when a program did not build on this
  // Mac: the missing file is what rules its source out.
  readonly deviceCommand?: string;
  readonly usbCommand?: string;
  // why: which source serves a phone turns on its iOS version, and the USB one finds it by name; both
  // come from the physical handler, the one place that runs `devicectl` for a phone.
  readonly phoneFacts?: (udid: string) => Promise<PhoneFacts>;
  readonly filesystem: Filesystem;
  /** why: absent when the simulators live in Xcode's own set, which the capture program searches by default. */
  readonly deviceSet?: string;
}

export function createIosScreenCapture(options: IosScreenCaptureOptions): ScreenCapture {
  // why: speaks only of the simulator program, so a Mac without a phone's programs still reports
  // streaming available; their absence refuses a physical open.
  const unavailable = async (): Promise<string | undefined> =>
    (await missing(options.filesystem, options.command))
      ? `No screen capture program at ${options.command}`
      : undefined;
  const phoneSources = [
    coreDeviceSource(options, options.filesystem, options.deviceCommand),
    usbSource(options, options.filesystem, options.usbCommand),
  ];

  return {
    open: async (device, settings, signal) => {
      const udid = device.deviceId;
      if (isPhysicalDriverDevice(device)) {
        const readPhone = async () => (await options.phoneFacts?.(udid)) ?? {};
        return openPhoneScreen(phoneSources, udid, readPhone, settings, signal);
      }
      const reason = await unavailable();
      if (reason !== undefined) throw new ScreenUnavailableError(reason);
      if (signal.aborted)
        throw new ScreenUnavailableError("The capture was stopped before it started");
      const env =
        options.deviceSet === undefined ? {} : { SIMLOCK_IOS_DEVICE_SET: options.deviceSet };
      return startCaptureProgram(options, { command: options.command, env }, udid, settings);
    },
    unavailable,
  };
}
