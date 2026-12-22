import type { DriverAdvisory } from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { runCommand } from "./command-run.js";
import { coreDeviceRefusal, missing, type PhoneFacts } from "./phone-screen.js";

export interface CameraAdvisoryOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly processRunner: ProcessRunner;
  readonly deviceCommand?: string;
  readonly usbCommand?: string;
  readonly attachedPhones: () => Promise<readonly AttachedPhone[]>;
}

export interface AttachedPhone extends PhoneFacts {
  readonly udid: string;
}

const STATUS_LIMIT_MS = 10_000;

// why: silent unless a cabled iPhone can stream over USB only, because most workers never need the
// permission; and it only reads the permission, because a dialog on an unattended worker has nobody
// to answer it.
export async function cameraAdvisories(
  options: CameraAdvisoryOptions,
): Promise<readonly DriverAdvisory[]> {
  const { deviceCommand, filesystem, usbCommand } = options;
  if (usbCommand === undefined || (await missing(filesystem, usbCommand))) return [];
  // why: an advisory is a hint; a device list or a status that cannot be read gives none.
  const phones = await options.attachedPhones().catch(() => []);
  const overUsb: string[] = [];
  for (const phone of phones) {
    const refusal = await coreDeviceRefusal(filesystem, deviceCommand, phone.udid, phone);
    if (refusal !== undefined) overUsb.push(phone.udid);
  }
  if (overUsb.length === 0) return [];
  const status = await runCommand(
    options.processRunner,
    options.clock,
    usbCommand,
    ["--camera-status"],
    STATUS_LIMIT_MS,
  ).catch(() => undefined);
  const camera =
    status?.kind === "finished" && status.result.code === 0 ? status.result.stdout.trim() : "";
  if (camera === "" || camera === "authorized") return [];
  return [
    {
      code: "usb-capture-camera",
      message: `The screen of ${overUsb.join(", ")} streams over USB, which needs the Camera permission on this Mac, and it is ${camera}. Run \`simlock device allow-camera\` at the Mac.`,
    },
  ];
}
