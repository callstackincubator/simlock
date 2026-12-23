import { PassthroughRefusedError } from "../../../../driver-api/index.js";
import { otherDeviceRefusal } from "../../../other-device-refusal.js";

/**
 * why: ADR 0047 §1. `xcrun simctl help` (Xcode 27.0) puts the device first among a verb's
 * operands for these verbs. `DEVICELESS_VERBS` names the verbs that can run
 * without a device, and `NO_OWN_FORM_VERBS` the verbs that are always refused. Other
 * unfilled verbs need the lease's UDID in a device operand.
 */
const DEVICE_FIRST_VERBS: ReadonlySet<string> = new Set([
  "addmedia",
  "appinfo",
  "boot",
  "bootstatus",
  "get_app_container",
  "getenv",
  "icloud_sync",
  "install",
  "install_app_data",
  "io",
  "keychain",
  "listapps",
  "location",
  "openurl",
  "privacy",
  "push",
  "reboot",
  "rename",
  "shutdown",
  "status_bar",
  "terminate",
  "ui",
  "uninstall",
  "upgrade",
]);

/** why: These verbs take their own options first, then the device; `-a` takes a separate value, and so does `launch`'s `-w`. */
const DEVICE_AFTER_OPTIONS_VERBS: ReadonlySet<string> = new Set([
  "launch",
  "spawn",
  "pbcopy",
  "pbpaste",
]);

// why: simctl 27.2's `launch` takes the word after `-w` as its value (`sandbox-simctl.ts` reads it so too); `spawn`'s `-w` is a flag.
function takesSeparateValue(verb: string, option: string | undefined): boolean {
  return option === "-a" || (verb === "launch" && option === "-w");
}

const BOOTED = "booted";

/** why: `simctl pbsync` takes `host` for the Mac's pasteboard in place of a device. */
const PASTEBOARD_HOST = "host";

/** why: These verbs take no device operand (ADR 0047 §1), so they pass with no device named. */
const DEVICELESS_VERBS: ReadonlySet<string> = new Set(["list", "help", "runtime"]);

/** why: `simctl` gives these verbs a device pair or a runtime, never the lease's device alone, so naming the device cannot help the caller. */
const NO_OWN_FORM_VERBS: ReadonlySet<string> = new Set([
  "pair",
  "pair_activate",
  "personalization",
  "unpair",
]);

export const UUID_OPERAND = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** why: A caller may leave the device out (ADR 0047 §1); this puts it where `simctl` expects it unless the caller already named it. */
export function fillSimctlDevice(args: readonly string[], udid: string): readonly string[] {
  const verb = args[0];
  if (verb === undefined) return args;
  let index = 1;
  if (DEVICE_AFTER_OPTIONS_VERBS.has(verb)) {
    while (args[index]?.startsWith("-") === true) {
      index += takesSeparateValue(verb, args[index]) ? 2 : 1;
    }
  } else if (!DEVICE_FIRST_VERBS.has(verb)) {
    return DEVICELESS_VERBS.has(verb) ? args : requireOwnDevice(args, udid);
  }
  if (verb === "shutdown") return shutDownOwnDevice(args, udid);
  const named = args[index];
  if (named?.toLowerCase() === udid.toLowerCase()) return args;
  if (named !== undefined && (isBooted(named) || UUID_OPERAND.test(named))) {
    throw otherDeviceRefusal("simctl", args, named, udid);
  }
  return [...args.slice(0, index), udid, ...args.slice(index)];
}

/** why: `simctl` reads `booted` in any letter case. */
export function isBooted(word: string): boolean {
  return word.toLowerCase() === BOOTED;
}

/** why: `simctl shutdown` stops every device it is given, by UDID or by name, though its help shows one; so each word must be the lease's own. */
function shutDownOwnDevice(args: readonly string[], udid: string): readonly string[] {
  const [verb = "", ...words] = args;
  const other = words.find((word) => word.toLowerCase() !== udid.toLowerCase());
  if (other !== undefined) throw otherDeviceRefusal("simctl", args, other, udid);
  return words.length === 0 ? [verb, udid] : args;
}

/**
 * why: A verb on neither list gives no place to put the device, and some of them (`logverbose`,
 * `diagnose`) act on every booted simulator when none is named; the caller must write its own UDID.
 */
function requireOwnDevice(args: readonly string[], udid: string): readonly string[] {
  const [verb = "", ...operands] = args;
  if (collectsEveryDevice(verb, operands))
    throw new PassthroughRefusedError(
      "simctl",
      `Refusing \`simctl ${args.join(" ")}\`: ${ALL_LOGS_GUIDANCE}`,
    );
  if (NO_OWN_FORM_VERBS.has(verb))
    throw new PassthroughRefusedError(
      "simctl",
      `Refusing \`simctl ${args.join(" ")}\`: it can change another agent's simulator, and no form of it acts on this lease's device alone.`,
    );
  const words = simctlDeviceOperands(verb, operands);
  const selector = verb === "diagnose" ? `--udid=${udid}` : udid;
  const isOwn = (word: string) => word.toLowerCase() === udid.toLowerCase();
  // why: `simctl` resolves a device by name too. In a slot that only holds a device (diagnose's `--udid=`, pbsync but for `host`) any word that is not this lease's UDID is another device.
  const everyWordIsDevice = verb === "pbsync" || verb === "diagnose";
  const named = words.find(
    (word) =>
      !isOwn(word) &&
      (isBooted(word) ||
        UUID_OPERAND.test(word) ||
        (everyWordIsDevice && !(verb === "pbsync" && word === PASTEBOARD_HOST))),
  );
  if (named !== undefined) {
    throw otherDeviceRefusal(
      "simctl",
      args,
      named,
      udid,
      `Name this lease's device with \`${selector}\` instead.`,
    );
  }
  if (!words.some(isOwn)) {
    throw new PassthroughRefusedError(
      "simctl",
      `Refusing \`simctl ${args.join(" ")}\`: it names no device, and it could reach every booted simulator or another agent's. Name this lease's device with \`${selector}\`.`,
    );
  }
  return args;
}

/**
 * why: `simctl help` places the device in `--udid=` for diagnose, in both
 * positions for pbsync, and first for logverbose and clone.
 * Restrict other unfilled verbs to the first operand so a later word cannot stand in for a device.
 */
export function simctlDeviceOperands(verb: string, operands: readonly string[]): readonly string[] {
  if (verb === "diagnose") {
    return operands.flatMap((operand) => (operand.startsWith("--udid=") ? [operand.slice(7)] : []));
  }
  if (verb === "pbsync") {
    return operands.filter((operand) => !/^-[pv]+$/.test(operand)).slice(0, 2);
  }
  return operands.slice(0, 1);
}

/** why: `simctl diagnose --all-logs` ignores every `--udid` and collects from every simulator (`simctl help diagnose`); `simctl` compares only that prefix, so `--all-logs1` does the same. */
export function collectsEveryDevice(verb: string, operands: readonly string[]): boolean {
  return verb === "diagnose" && operands.some((operand) => operand.startsWith("--all-logs"));
}

export const ALL_LOGS_GUIDANCE =
  "`--all-logs` collects from every simulator, other agents' included, whatever device is named. Drop it and name your own device with `--udid=<UDID>`.";
