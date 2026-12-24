import { basename, join } from "node:path";

import { DriverCrashError, type DriverDevice } from "../../../../driver-api/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { ProcessResult, ProcessRunner } from "../../../../ports/process/index.js";
import { ADB_DEVICES_TIMEOUT_MS } from "../../adb-server-service.js";
import { type AndroidDriverData, isAndroidDriverData } from "./data.js";

export const SEED_AVD_NAME = "simlock";
// why: `avdmanager create` and `delete` write or remove a config and an empty data image, in seconds; past this the call is taken as hung.
export const AVDMANAGER_TIMEOUT_MS = 60_000;
// why: the same bound `emulator -help` has; `-version` only prints.
const EMULATOR_VERSION_TIMEOUT_MS = 30_000;

export interface AdbToolsOptions {
  readonly adb: string;
  readonly clock: Clock;
  readonly deviceRoot: string;
  readonly emulator: string;
  /** why: the scoped environment of Simlock's adb server and AVD home, which every call carries. */
  readonly env: () => NodeJS.ProcessEnv;
  readonly processRunner: ProcessRunner;
}

export interface AdbSerialScan {
  readonly settledSerials: readonly string[];
  readonly unattributableTransitionalSerial: boolean;
}

export class AdbTools {
  readonly #options: AdbToolsOptions;

  constructor(options: AdbToolsOptions) {
    this.#options = options;
  }

  env(): NodeJS.ProcessEnv {
    return this.#options.env();
  }

  async runOrThrow(
    command: string,
    args: readonly string[],
    options: {
      readonly timeoutMs: number;
      readonly env?: NodeJS.ProcessEnv;
      readonly signal?: AbortSignal;
      readonly accepts?: (result: ProcessResult) => boolean;
    },
  ): Promise<ProcessResult> {
    options.signal?.throwIfAborted();
    const { accepts, ...runOptions } = options;
    // why: The scoped environment unless a caller supplies its own: destroyLegacy points avdmanager
    // at the legacy AVD home, and the seed avdmanager call at its scratch folder.
    const result = await this.#options.processRunner.run(command, args, {
      ...runOptions,
      env: options.env ?? this.env(),
    });
    // why: a child the runner ended on the abort answers a code that would read as the command's own failure.
    options.signal?.throwIfAborted();
    if (result.code !== 0 && accepts?.(result) !== true) {
      throw new DriverCrashError(
        `${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout).trimEnd()}`,
      );
    }
    return result;
  }

  async scanSerials(): Promise<AdbSerialScan> {
    const attached = await this.runOrThrow(this.#options.adb, ["devices"], {
      timeoutMs: ADB_DEVICES_TIMEOUT_MS,
    });
    const settledSerials: string[] = [];
    let unattributableTransitionalSerial = false;
    for (const match of attached.stdout.matchAll(/^((?:emulator)-\d+)\s+(\S+)$/gm)) {
      const candidate = match[1];
      const state = match[2];
      if (candidate === undefined || state === undefined) continue;
      if (state === "device") {
        settledSerials.push(candidate);
      } else {
        unattributableTransitionalSerial = true;
      }
    }
    return { settledSerials, unattributableTransitionalSerial };
  }

  async shellOrUndefined(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<ProcessResult | undefined> {
    try {
      return await this.runOrThrow(this.#options.adb, args, { timeoutMs });
    } catch {
      return undefined;
    }
  }

  async emulatorVersion(): Promise<string> {
    const result = await this.runOrThrow(this.#options.emulator, ["-version"], {
      timeoutMs: EMULATOR_VERSION_TIMEOUT_MS,
    });
    return result.stdout.trim();
  }

  /** why: a copy's AVD sits in its own folder under the root; a device made before copies sat at `<root>/<avdName>.avd`. */
  avdFolder(data: AndroidDriverData): string {
    return data.avdHome === undefined
      ? join(this.#options.deviceRoot, `${data.avdName}.avd`)
      : join(data.avdHome, `${SEED_AVD_NAME}.avd`);
  }

  dataFor(device: DriverDevice): AndroidDriverData {
    if (!isAndroidDriverData(device.driverData)) {
      throw new Error(`Android device ${device.deviceId} has invalid driver data`);
    }
    const { avdHome, avdName } = device.driverData;
    if (device.deviceId !== (avdHome === undefined ? avdName : basename(avdHome))) {
      throw new Error(`Android device id ${device.deviceId} does not match AVD ${avdName}`);
    }
    // why: `destroy` deletes this folder whole, so only the folder the root holds for this device id is accepted (safety rule 8).
    if (avdHome !== undefined && avdHome !== join(this.#options.deviceRoot, device.deviceId)) {
      throw new Error(`Android device ${device.deviceId} names a folder outside the root`);
    }
    return device.driverData;
  }

  now(): number {
    return this.#options.clock.now();
  }

  /** why: a `signal` that aborts during the wait ends it at once, so a caller that checks it next stops without sitting out the rest of the interval; one already aborted when the call starts waits the whole interval. */
  delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.#options.clock.setTimer(milliseconds, () => {
        signal?.removeEventListener("abort", stop);
        resolve();
      });
      const stop = (): void => {
        this.#options.clock.cancel(timer);
        resolve();
      };
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}

export function deviceIdOf(data: AndroidDriverData): string {
  return data.avdHome === undefined ? data.avdName : basename(data.avdHome);
}

export function serialFor(port: number): string {
  return `emulator-${port}`;
}
