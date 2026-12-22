import type { DriverAdvisory } from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../../ports/process/index.js";
import { programEnvironment } from "./capture-program.js";
import { runCommand } from "./command-run.js";
import { CANNOT_SERVE_EXIT, coreDeviceRefusal, missing, type PhoneFacts } from "./phone-screen.js";

export interface CameraAdvisoryOptions {
  readonly clock: Clock;
  readonly environment: NodeJS.ProcessEnv;
  readonly filesystem: Filesystem;
  readonly processRunner: ProcessRunner;
  readonly deviceCommand?: string;
  readonly usbCommand?: string;
  readonly attachedPhones: () => Promise<readonly AttachedPhone[]>;
}

export interface AttachedPhone extends PhoneFacts {
  readonly udid: string;
}

const ANSWER_LIMIT_MS = 10_000;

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
  const refusals = await Promise.all(
    phones.map((phone) => coreDeviceRefusal(filesystem, deviceCommand, phone.udid, phone)),
  );
  // why: a CoreDevice too old sends every iPhone to USB, and only the device program reads its version.
  const allOverUsb =
    deviceCommand !== undefined &&
    refusals.includes(undefined) &&
    (await answerOf(options, deviceCommand, "--check"))?.code === CANNOT_SERVE_EXIT;
  const overUsb = phones
    .filter((_phone, index) => allOverUsb || refusals[index] !== undefined)
    .map(({ udid }) => udid);
  if (overUsb.length === 0) return [];
  const status = await answerOf(options, usbCommand, "--camera-status");
  const camera = status?.code === 0 ? status.stdout.trim() : "";
  if (camera === "" || camera === "authorized") return [];
  return [
    {
      code: "usb-capture-camera",
      message: `The screen of ${overUsb.join(", ")} streams over USB, which needs the Camera permission on this Mac, and it is ${camera}. Run \`simlock device allow-camera\` at the Mac.`,
    },
  ];
}

async function answerOf(
  options: CameraAdvisoryOptions,
  command: string,
  question: string,
): Promise<ProcessResult | undefined> {
  const outcome = await runCommand(
    options.processRunner,
    options.clock,
    command,
    [question],
    ANSWER_LIMIT_MS,
    undefined,
    programEnvironment(options.environment),
  ).catch(() => undefined);
  return outcome?.kind === "finished" ? outcome.result : undefined;
}
