import { SandboxRejectedError, type SandboxRejectionReason } from "../../../../driver-api/index.js";
import { runCommand } from "../../command-run.js";
import type { IosDriverOptions } from "../../services.js";
import { simctlConfigOf } from "./definition.js";
import { writeJailScripts } from "./jail-xcrun.js";

/** why: ADR 0103 §4: the pairs the sandbox was checked on; a new pair is added by a release, after the steps in `toolchain.md` "The simulator jail". */
const CHECKED_PLATFORMS: readonly { readonly macos: number; readonly xcode: number }[] = [
  { macos: 26, xcode: 27 },
  { macos: 27, xcode: 27 },
];

/** why: the three files of `dist/jail/` the sandbox needs: the checker, the library and the profile. */
const JAIL_FILES = ["simlock-jail", "libsimlock-jail.dylib", "profile.sb"] as const;

const READ_TIMEOUT_MS = 10_000;

function reject(reason: SandboxRejectionReason, summary: string): SandboxRejectedError {
  return new SandboxRejectedError(reason, summary);
}

async function output(
  options: IosDriverOptions,
  command: string,
  args: readonly string[],
): Promise<string | undefined> {
  try {
    const outcome = await runCommand(
      options.processRunner,
      options.clock,
      command,
      args,
      READ_TIMEOUT_MS,
    );
    return outcome.kind === "finished" && outcome.result.code === 0
      ? outcome.result.stdout
      : undefined;
  } catch {
    // why: a program that cannot start is a version the sandbox cannot read, which refuses iOS the same way.
    return undefined;
  }
}

function checkedList(key: "macos" | "xcode"): string {
  return [...new Set(CHECKED_PLATFORMS.map((platform) => platform[key]))].join(", ");
}

function refuseMajor(
  key: "macos" | "xcode",
  major: number | undefined,
): SandboxRejectedError | undefined {
  const label = key === "macos" ? "macOS" : "Xcode";
  const reason = key === "macos" ? "unchecked-macos" : "unchecked-xcode";
  if (major === undefined) {
    return reject(reason, `the iOS sandbox could not read this worker's ${label} version`);
  }
  if (CHECKED_PLATFORMS.some((platform) => platform[key] === major)) return undefined;
  return reject(
    reason,
    `the iOS sandbox was checked on ${label} ${checkedList(key)} only, and this worker runs ${label} ${String(major)}`,
  );
}

function majorOf(text: string | undefined, pattern: RegExp): number | undefined {
  const found = text === undefined ? undefined : pattern.exec(text)?.[1];
  return found === undefined ? undefined : Number(found);
}

async function missingFiles(options: IosDriverOptions): Promise<boolean> {
  const directory = options.jail?.directory;
  if (directory === undefined) return true;
  const present = await Promise.all(
    JAIL_FILES.map((file) => options.filesystem.exists(`${directory}/${file}`)),
  );
  return present.includes(false);
}

/**
 * why: ADR 0103 §4: a sandboxed worker serves iOS only on a Mac, macOS, Xcode and device set the
 * sandbox was checked on, and says which one it was not; every refusal is a `SandboxRejectedError`
 * that costs this platform and nothing else.
 */
async function assertSandboxPlatform(
  options: IosDriverOptions,
  deviceSet: "simlock" | "default",
): Promise<void> {
  if (deviceSet === "default") {
    throw reject(
      "device-set",
      "drivers.ios.deviceSet: default lets DeviceHub or Simulator.app boot a simulator without the sandbox; use the simlock set",
    );
  }
  if ((await output(options, "sysctl", ["-n", "hw.optional.arm64"]))?.trim() !== "1") {
    throw reject("not-apple-silicon", "the iOS sandbox runs on Apple silicon only");
  }
  const macos = majorOf(await output(options, "sw_vers", ["-productVersion"]), /^(\d+)/);
  const xcode = majorOf(await output(options, "xcodebuild", ["-version"]), /^Xcode (\d+)/m);
  const refused = refuseMajor("macos", macos) ?? refuseMajor("xcode", xcode);
  if (refused !== undefined) throw refused;
  if (await missingFiles(options)) {
    throw reject(
      "missing-files",
      "the iOS sandbox's files are not built (dist/jail/); build on a Mac with Xcode",
    );
  }
}

/** why: ADR 0103 §4: the sandbox is checked, and its scripts written, before the platform proves its device set: a sandbox the worker cannot run refuses iOS, never starts it unsandboxed. */
export async function prepareSandbox(
  options: IosDriverOptions,
  deviceSet: "simlock" | "default",
): Promise<void> {
  if (simctlConfigOf(options.config).sandbox?.enabled !== true) return;
  await assertSandboxPlatform(options, deviceSet);
  await writeJailScripts(options.filesystem, {
    jailDirectory: options.jail?.directory ?? "",
    simlockHome: options.simlockHome,
  });
}
