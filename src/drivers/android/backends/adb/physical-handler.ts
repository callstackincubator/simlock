import {
  type DriverAdvisory,
  type PassthroughCommand,
  type PassthroughContext,
  PassthroughRefusedError,
  type PhysicalDriverDevice,
  type PhysicalInspection,
  type EnrolledPhysical,
  type PresentPhysical,
  type ReclaimResult,
  uninstallPlan,
} from "../../../../driver-api/index.js";
import { ScreenUnavailableError } from "../../../../driver-api/io/screen/index.js";
import type { ProcessResult, ProcessRunner } from "../../../../ports/process/index.js";
import type { TcpStreamConnector } from "../../../../ports/tcp/index.js";
import type { ScreenTarget } from "../../screen/index.js";
import {
  type AdbGateAnswer,
  DEFAULT_ADB_PORT,
  DefaultAdbServerGate,
  type DefaultAdbServerGateOptions,
} from "./default-adb-server.js";
import { afterWaitFor } from "../../passthrough-rules.js";

export const PHYSICAL_RECLAIM_ESTIMATE_MS = 90_000;

const READ_TIMEOUT_MS = 30_000;
const UNINSTALL_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const PORT = String(DEFAULT_ADB_PORT);

const STRIPPED_ENV_KEYS = ["ANDROID_ADB_SERVER_ADDRESS", "ADB_SERVER_SOCKET", "ANDROID_SERIAL"];

const REFUSED_SUBCOMMANDS = new Set([
  "kill-server",
  "start-server",
  "server",
  "nodaemon",
  "connect",
  "disconnect",
  "pair",
  "reconnect",
  "tcpip",
  "usb",
  "detach",
  "reboot-bootloader",
]);
const REFUSED_REBOOT_TARGETS = new Set([
  "bootloader",
  "sideload",
  "sideload-auto-reboot",
  "recovery",
  "fastboot",
]);

// why: ADR 0080 §3: only a `host:port` address is connected again; an mDNS name is left to adb.
const NETWORK_ADDRESS = /^[^\s:]+:\d{1,5}$/;
const USER_ID = /^\d{1,6}$/;
const PACKAGE_LINE = /^package:([A-Za-z0-9_.]+)$/;

interface ListedTransport {
  readonly serial: string;
  readonly state: string;
  readonly usb: boolean;
  readonly emulator: boolean;
}

type Ran =
  | { readonly kind: "blocked"; readonly answer: Exclude<AdbGateAnswer, { open: true }> }
  | { readonly kind: "failed" }
  | { readonly kind: "ok"; readonly stdout: string };

type Refusal = Extract<PhysicalInspection, { enrollable: false }>;

const EMULATOR_REFUSAL: Refusal = {
  enrollable: false,
  message: "an emulator is not a phone, whatever it is connected through",
  reason: "unsupported-kind",
};

export class AndroidPhysicalHandler {
  readonly #gate: DefaultAdbServerGate;
  readonly #adb: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #processRunner: ProcessRunner;
  readonly #isBareShell: (args: readonly string[]) => boolean;
  readonly #platform: NodeJS.Platform;
  readonly #networkDevices: boolean;

  constructor(
    options: Omit<DefaultAdbServerGateOptions, "env"> & {
      readonly baseEnv: NodeJS.ProcessEnv;
      // why: the driver's own test, so one place decides what the interactive shell is.
      readonly isBareShell: (args: readonly string[]) => boolean;
      // why: how a USB transport is told apart depends on the host's adb; injected so Windows can be tested anywhere.
      readonly platform?: NodeJS.Platform;
      // why: ADR 0080 §1: the worker's `android.networkDevices`, off by default.
      readonly networkDevices?: boolean;
    },
  ) {
    this.#platform = options.platform ?? process.platform;
    this.#networkDevices = options.networkDevices ?? false;
    this.#isBareShell = options.isBareShell;
    this.#adb = options.adb;
    this.#processRunner = options.processRunner;
    const env = phoneEnv(options.baseEnv);
    this.#env = env;
    this.#gate = new DefaultAdbServerGate({ ...options, env });
  }

  /**
   * why: where one phone's scrcpy session runs. Every step passes the same version check every other
   * phone command passes, and only then runs `adb -P 5037` with this handler's environment or opens a
   * raw connection to port 5037, so the capture never names a port or a check.
   */
  screenTargetFor(
    device: Pick<PhysicalDriverDevice, "deviceId">,
    tcp: TcpStreamConnector,
  ): ScreenTarget {
    const serial = device.deviceId;
    const checked = async (): Promise<void> => {
      const answer = await this.#gate.check();
      if (!answer.open) throw new ScreenUnavailableError(answer.message);
    };
    return {
      connect: async (timeoutMs) => {
        await checked();
        return await tcp.connect(DEFAULT_ADB_PORT, timeoutMs);
      },
      serial,
      spawn: async (args) => {
        await checked();
        return this.#processRunner.spawn(this.#adb, ["-P", PORT, "-s", serial, ...args], {
          env: this.#env,
        });
      },
      run: async (args, timeoutMs) => {
        await checked();
        return await this.#processRunner.run(this.#adb, ["-P", PORT, "-s", serial, ...args], {
          env: this.#env,
          timeoutMs,
        });
      },
    };
  }

  // why: a phone's adb call goes through the same version check as every other phone command.
  async runAdb(
    device: Pick<PhysicalDriverDevice, "deviceId">,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ProcessResult> {
    const answer = await this.#gate.check();
    if (!answer.open) throw new Error(answer.message);
    return await this.#processRunner.run(this.#adb, ["-P", PORT, "-s", device.deviceId, ...args], {
      env: this.#env,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async advisories(): Promise<readonly DriverAdvisory[]> {
    const answer = await this.#gate.check();
    if (answer.open) return [];
    return [
      { code: "adb-protocol-mismatch", message: `Physical Android devices: ${answer.message}` },
    ];
  }

  async inspectPhysical(id: string): Promise<PhysicalInspection> {
    const listing = await this.#run(["devices", "-l"], READ_TIMEOUT_MS);
    if (listing.kind !== "ok") return this.#refusal(listing, "the device list (adb devices -l)");

    const matching = parseDevices(listing.stdout, this.#platform).filter(
      (entry) => entry.serial === id,
    );
    const unusable = unenrollable(matching, this.#networkDevices);
    if (unusable !== undefined) return unusable;
    return this.#readDevice(id, !matching.some((entry) => entry.usb));
  }

  async #readDevice(id: string, network: boolean): Promise<PhysicalInspection> {
    let hardwareSerial: string | undefined;
    if (network) {
      const identity = await this.#readNetworkIdentity(id);
      if (identity.kind === "refused") return identity.refusal;
      hardwareSerial = identity.serial;
    }
    const facts = await this.#readPhoneFacts(id);
    if (facts.kind === "refused") return facts.refusal;
    return {
      apps: facts.apps,
      class: "phone",
      driverDeviceId: id,
      enrollable: true,
      model: facts.model,
      osVersion: facts.osVersion,
      ...(hardwareSerial === undefined ? {} : { hardwareSerial }),
    };
  }

  async #readNetworkIdentity(
    id: string,
  ): Promise<
    | { readonly kind: "ok"; readonly serial: string }
    | { readonly kind: "refused"; readonly refusal: Refusal }
  > {
    const emulator = await this.#refuseEmulator(id);
    if (emulator !== undefined) return { kind: "refused", refusal: emulator };
    const serial = await this.#readHardwareSerial(id);
    return serial.kind === "ok"
      ? { kind: "ok", serial: serial.value }
      : { kind: "refused", refusal: serial.refusal };
  }

  async #readPhoneFacts(id: string): Promise<
    | {
        readonly kind: "ok";
        readonly apps: readonly string[];
        readonly model: string;
        readonly osVersion: string;
      }
    | { readonly kind: "refused"; readonly refusal: Refusal }
  > {
    const model = await this.#readText(id, ["shell", "getprop", "ro.product.model"]);
    if (model.kind !== "ok") {
      return {
        kind: "refused",
        refusal: this.#refusal(model.ran, "the model (getprop ro.product.model)"),
      };
    }
    const level = await this.#readText(id, ["shell", "getprop", "ro.build.version.sdk"]);
    if (level.kind !== "ok") {
      return {
        kind: "refused",
        refusal: this.#refusal(level.ran, "the API level (getprop ro.build.version.sdk)"),
      };
    }
    const user = await this.#readUser(id);
    if (user.kind !== "ok") {
      return { kind: "refused", refusal: this.#refusal(user.ran, "the current user id") };
    }
    const apps = await this.#readPackages(id, user.value);
    if (apps.kind !== "ok") {
      return {
        kind: "refused",
        refusal: this.#refusal(apps.ran, "the user apps (pm list packages -3)"),
      };
    }
    return { apps: apps.value, kind: "ok", model: model.value, osVersion: level.value };
  }

  // why: `adb connect 127.0.0.1:<port>` makes an emulator look like a network phone, so the emulator's own flags decide.
  async #refuseEmulator(id: string): Promise<Refusal | undefined> {
    for (const property of ["ro.boot.qemu", "ro.kernel.qemu"]) {
      const ran = await this.#run(["-s", id, "shell", "getprop", property], READ_TIMEOUT_MS);
      if (ran.kind !== "ok") return this.#refusal(ran, `the emulator flag (getprop ${property})`);
      if (ran.stdout.trim() === "1") {
        return EMULATOR_REFUSAL;
      }
    }
    return undefined;
  }

  async #hasHardwareSerial(id: string, recorded: string | undefined): Promise<boolean> {
    const read = await this.#readText(id, ["shell", "getprop", "ro.serialno"]);
    return read.kind === "ok" && read.value === recorded;
  }

  async #readHardwareSerial(
    id: string,
  ): Promise<
    | { readonly kind: "ok"; readonly value: string }
    | { readonly kind: "refused"; readonly refusal: Refusal }
  > {
    const serial = await this.#readText(id, ["shell", "getprop", "ro.serialno"]);
    if (serial.kind !== "ok") {
      return {
        kind: "refused",
        refusal: this.#refusal(serial.ran, "the hardware serial (getprop ro.serialno)"),
      };
    }
    return { kind: "ok", value: serial.value };
  }

  async listPresentPhysical(
    enrolled: readonly EnrolledPhysical[],
  ): Promise<readonly PresentPhysical[]> {
    const entries = await this.#listWithReconnects(enrolled);
    const answers: PresentPhysical[] = [];
    for (const { driverDeviceId, hardwareSerial } of enrolled) {
      const network = this.#networkDevices && hardwareSerial !== undefined;
      const matching = entries.filter(
        (entry) => entry.serial === driverDeviceId && (entry.usb || network),
      );
      if (matching.some((entry) => entry.state === "device")) {
        const same = !network || (await this.#hasHardwareSerial(driverDeviceId, hardwareSerial));
        const level = same
          ? await this.#readText(driverDeviceId, ["shell", "getprop", "ro.build.version.sdk"])
          : undefined;
        answers.push(
          level?.kind === "ok"
            ? { driverDeviceId, osVersion: level.value, present: true }
            : { driverDeviceId, present: false, reason: "not-present" },
        );
      } else if (matching.some((entry) => entry.state === "unauthorized")) {
        answers.push({ driverDeviceId, present: false, reason: "untrusted" });
      } else {
        answers.push({ driverDeviceId, present: false, reason: "not-present" });
      }
    }
    return answers;
  }

  // why: ADR 0080 §3: adb forgets a `host:port` transport when its server restarts, so every presence read connects the enrolled addresses the listing lacks, then lists again.
  async #listWithReconnects(
    enrolled: readonly EnrolledPhysical[],
  ): Promise<readonly ListedTransport[]> {
    const listing = await this.#run(["devices", "-l"], READ_TIMEOUT_MS);
    if (listing.kind !== "ok") return [];
    const first = parseDevices(listing.stdout, this.#platform);
    const missing = this.#networkDevices
      ? enrolled.filter(
          ({ driverDeviceId }) =>
            NETWORK_ADDRESS.test(driverDeviceId) &&
            !first.some((entry) => entry.serial === driverDeviceId),
        )
      : [];
    if (missing.length === 0) return first;
    // why: `adb connect` exits 0 when it fails, so its result is ignored and the next listing is the outcome.
    await Promise.all(
      missing.map(({ driverDeviceId }) =>
        this.#run(["connect", driverDeviceId], CONNECT_TIMEOUT_MS),
      ),
    );
    const again = await this.#run(["devices", "-l"], READ_TIMEOUT_MS);
    return again.kind === "ok" ? parseDevices(again.stdout, this.#platform) : [];
  }

  async listAttachedPhysical(): Promise<readonly string[]> {
    const listing = await this.#run(["devices", "-l"], READ_TIMEOUT_MS);
    if (listing.kind === "blocked") throw new Error(listing.answer.message);
    if (listing.kind === "failed") {
      throw new Error("could not read the device list (adb devices -l)");
    }
    const serials = parseDevices(listing.stdout, this.#platform)
      .filter((entry) => entry.usb || (this.#networkDevices && !entry.emulator))
      .map((entry) => entry.serial);
    return [...new Set(serials)].sort();
  }

  async reclaim(device: PhysicalDriverDevice): Promise<ReclaimResult> {
    const serial = device.deviceId;
    await this.#assertEnrolledPhone(device);
    const user = await this.#readUser(serial);
    if (user.kind !== "ok") throw failure("the current user id", user.ran);
    const before = await this.#readPackages(serial, user.value);
    if (before.kind !== "ok") throw failure("the user apps", before.ran);

    const plan = uninstallPlan(before.value, device.enrolledApps);
    for (const name of plan.uninstall) {
      const ran = await this.#run(
        ["-s", serial, "shell", "pm", "uninstall", "--user", user.value, name],
        UNINSTALL_TIMEOUT_MS,
      );
      if (ran.kind !== "ok" || ran.stdout.trim() !== "Success") {
        throw failure(`the uninstall of ${name}`, ran);
      }
    }

    const after = await this.#readPackages(serial, user.value);
    if (after.kind !== "ok") throw failure("the user apps after the uninstalls", after.ran);
    const left = uninstallPlan(after.value, device.enrolledApps).uninstall;
    if (left.length > 0) {
      throw new Error(`physical reclaim left apps installed: ${left.join(", ")}`);
    }
    return { missingApps: plan.missing, state: "ready", strategy: "uninstall" };
  }

  // why: a lease can end before the watcher sees the address change hands, so nothing is uninstalled before the phone proves it is the enrolled one (ADR 0080 §2).
  async #assertEnrolledPhone(device: PhysicalDriverDevice): Promise<void> {
    if (device.hardwareSerial === undefined) return;
    const serial = device.deviceId;
    const read = await this.#readText(serial, ["shell", "getprop", "ro.serialno"]);
    if (read.kind !== "ok") throw failure("the hardware serial", read.ran);
    if (read.value !== device.hardwareSerial) {
      throw new Error(
        `the phone at ${serial} is not the enrolled one (hardware serial ${read.value}, enrolled ${device.hardwareSerial})`,
      );
    }
  }

  async passthrough(
    device: PhysicalDriverDevice,
    args: readonly string[],
    context: PassthroughContext | undefined,
  ): Promise<PassthroughCommand> {
    this.#assertProxyable(args, context);
    const answer = await this.#gate.check();
    if (!answer.open) {
      throw new PassthroughRefusedError(
        "adb",
        `Refusing \`adb\` on this device: ${answer.message}`,
      );
    }
    return {
      args: ["-P", PORT, "-s", device.deviceId, ...args],
      command: this.#adb,
      env: { ANDROID_ADB_SERVER_PORT: PORT },
      unsetEnv: STRIPPED_ENV_KEYS,
    };
  }

  #assertProxyable(args: readonly string[], context: PassthroughContext | undefined): void {
    const reason = refusalReason(args, context, this.#isBareShell);
    if (reason !== undefined) {
      throw new PassthroughRefusedError("adb", `Refusing \`adb ${args.join(" ")}\`: ${reason}`);
    }
  }

  #refusal(ran: Ran, read: string): Refusal {
    if (ran.kind === "blocked") {
      return ran.answer.kind === "mismatch"
        ? { enrollable: false, message: ran.answer.message, reason: "not-connected" }
        : { enrollable: false, message: ran.answer.message, reason: "unreadable" };
    }
    return { enrollable: false, message: `could not read ${read}`, reason: "unreadable" };
  }

  async #readText(
    serial: string,
    rest: readonly string[],
  ): Promise<
    { readonly kind: "ok"; readonly value: string } | { readonly kind: "failed"; readonly ran: Ran }
  > {
    const ran = await this.#run(["-s", serial, ...rest], READ_TIMEOUT_MS);
    if (ran.kind !== "ok") return { kind: "failed", ran };
    const value = ran.stdout.trim();
    return value === "" ? { kind: "failed", ran: { kind: "failed" } } : { kind: "ok", value };
  }

  async #readUser(
    serial: string,
  ): Promise<
    { readonly kind: "ok"; readonly value: string } | { readonly kind: "failed"; readonly ran: Ran }
  > {
    const ran = await this.#run(["-s", serial, "shell", "am", "get-current-user"], READ_TIMEOUT_MS);
    if (ran.kind !== "ok") return { kind: "failed", ran };
    const value = ran.stdout.trim();
    return USER_ID.test(value)
      ? { kind: "ok", value }
      : { kind: "failed", ran: { kind: "failed" } };
  }

  async #readPackages(
    serial: string,
    userId: string,
  ): Promise<
    | { readonly kind: "ok"; readonly value: readonly string[] }
    | { readonly kind: "failed"; readonly ran: Ran }
  > {
    const ran = await this.#run(
      ["-s", serial, "shell", "pm", "list", "packages", "-3", "--user", userId],
      READ_TIMEOUT_MS,
    );
    if (ran.kind !== "ok") return { kind: "failed", ran };
    const names: string[] = [];
    for (const raw of ran.stdout.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "") continue;
      const matched = PACKAGE_LINE.exec(line);
      if (matched?.[1] === undefined) return { kind: "failed", ran: { kind: "failed" } };
      names.push(matched[1]);
    }
    return { kind: "ok", value: names };
  }

  async #run(rest: readonly string[], timeoutMs: number): Promise<Ran> {
    const answer = await this.#gate.check();
    if (!answer.open) return { answer, kind: "blocked" };
    try {
      const result = await this.#processRunner.run(this.#adb, ["-P", PORT, ...rest], {
        env: this.#env,
        timeoutMs,
      });
      return result.code === 0 ? { kind: "ok", stdout: result.stdout } : { kind: "failed" };
    } catch {
      return { kind: "failed" };
    }
  }
}

function failure(read: string, ran: Ran): Error {
  return ran.kind === "blocked"
    ? new Error(`physical reclaim stopped: ${ran.answer.message}`)
    : new Error(`physical reclaim could not read ${read}`);
}

function parseDevices(output: string, platform: NodeJS.Platform): ListedTransport[] {
  const entries: ListedTransport[] = [];
  for (const line of output.split("\n")) {
    if (line.startsWith("List of devices attached")) continue;
    const tokens = line.trim().split(/\s+/);
    const [serial, state] = tokens;
    if (serial === undefined || state === undefined) continue;
    const usb =
      tokens.some((token) => token.startsWith("usb:")) ||
      (platform === "win32" && !isNetworkOrEmulatorSerial(serial));
    entries.push({ emulator: /^emulator-\d+$/.test(serial), serial, state, usb });
  }
  return entries;
}

/**
 * why: adb on Windows lists no `usb:` path for any transport, so there the serial tells the kinds
 * apart: a network transport is `host:port` or an mDNS service name (`..._adb-tls-connect._tcp`),
 * an emulator is `emulator-<port>`, and anything else is a USB device.
 */
function isNetworkOrEmulatorSerial(serial: string): boolean {
  return /:\d+$/.test(serial) || serial.includes("._tcp") || /^emulator-\d+$/.test(serial);
}

function phoneEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  env.ANDROID_ADB_SERVER_PORT = PORT;
  return env;
}

function unenrollable(
  matching: readonly ListedTransport[],
  networkDevices: boolean,
): Refusal | undefined {
  const usb = matching.filter((entry) => entry.usb);
  if (usb.some((entry) => entry.state === "device")) return undefined;
  const network = networkDevices ? matching.filter((entry) => !entry.usb && !entry.emulator) : [];
  if (networkDevices && usb.length === 0 && matching.some((entry) => entry.emulator)) {
    return EMULATOR_REFUSAL;
  }
  if (network.some((entry) => entry.state === "device")) return undefined;
  return notUsable(usb.concat(network), matching.length > 0 && usb.length === 0, networkDevices);
}

function notUsable(
  candidates: readonly ListedTransport[],
  onlyOtherKinds: boolean,
  networkDevices: boolean,
): Refusal {
  if (candidates.some((entry) => entry.state === "unauthorized")) {
    return {
      enrollable: false,
      message: "USB debugging is not authorized for this host on the device",
      reason: "untrusted",
    };
  }
  if (!networkDevices && onlyOtherKinds) {
    return {
      enrollable: false,
      message: "only USB-connected devices can be enrolled",
      reason: "network-only",
    };
  }
  return {
    enrollable: false,
    message: `the device is not connected to the adb server on port ${PORT}`,
    reason: "not-connected",
  };
}

function refusalReason(
  args: readonly string[],
  context: PassthroughContext | undefined,
  isBareShell: (args: readonly string[]) => boolean,
): string | undefined {
  const [subcommand = "", target = ""] = args.slice(afterWaitFor(args, 0));
  if (subcommand.startsWith("-")) {
    return "Simlock supplies the scope, so the command stays aimed at the leased phone.";
  }
  if (REFUSED_SUBCOMMANDS.has(subcommand)) {
    return "it would stop, start or move a server or transport that other holders share, or take the phone off USB for the next holder.";
  }
  if (subcommand === "reboot" && REFUSED_REBOOT_TARGETS.has(target)) {
    return "it takes the phone off adb.";
  }
  if (context?.hasTerminal === false && isBareShell(args)) {
    return "an interactive shell needs a terminal, and this one runs with none. Pass the command to run.";
  }
  return undefined;
}
