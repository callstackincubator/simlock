import { join } from "node:path";
import {
  DriverCrashError,
  KeptCategoriesError,
  type DriverDevice,
  type DeviceMode,
} from "../../../../driver-api/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import { iosRuntimeVersionFromId } from "./runtime-version.js";
import { type IosDriverData } from "./simulator-data.js";
import type { SimulatorSlimming } from "./slimming.js";

const OVERRIDES_FILE_NAME = "disabled.plist";
export const DEFAULT_OVERRIDES_ROOT = "/private/var/tmp";
const OVERRIDES_FOLDER_PREFIX = "com.apple.CoreSimulator.SimDevice.";

export interface SlimmedFact {
  readonly deviceId: string;
  readonly address: string;
  readonly categories: readonly string[];
  readonly durationMs: number;
  readonly simslimVersion: string;
}

export interface SlimSkippedFact {
  readonly deviceId: string;
  readonly reason: "runtime-too-old" | "unknown-runtime" | "apply-failed";
  readonly detail: string;
}

type SlimWrite = Awaited<ReturnType<SimulatorSlimming["write"]>>;

type SlimPlan =
  | { readonly kind: "off" }
  | { readonly kind: "skip"; readonly reason: SlimSkippedFact["reason"]; readonly detail: string }
  | { readonly kind: "apply"; readonly slimming: SimulatorSlimming };

interface SlimBootOptions {
  /** why: Simlock's own set; `undefined` under Xcode's. */
  readonly deviceSet: string | undefined;
  readonly filesystem: Filesystem;
  readonly fullBootTimeoutMs: number;
  readonly logger: Logger | undefined;
  readonly onSlimmed: ((fact: SlimmedFact) => void) | undefined;
  readonly onSlimSkipped: ((fact: SlimSkippedFact) => void) | undefined;
  readonly overridesRoot: string;
  readonly slimBootTimeoutMs: number;
  readonly slimming: SimulatorSlimming | undefined;
}

/** why: the part of SimctlBackend that has a simulator slimmed before its boot and judged after it, and that removes the settings folder with the simulator, which neither simctl nor the slimming program does (ADR 0133 §5). */
export class SlimBoot {
  readonly #options: SlimBootOptions;

  constructor(options: SlimBootOptions) {
    this.#options = options;
  }

  plan(
    data: IosDriverData,
    options: { readonly purpose: "prepare" | "recover"; readonly mode: DeviceMode },
  ): { readonly plan: SlimPlan; readonly bootstatusTimeoutMs: number } {
    const { fullBootTimeoutMs, slimBootTimeoutMs, slimming } = this.#options;
    if (options.purpose === "recover" || slimming === undefined || options.mode !== "slim") {
      return { bootstatusTimeoutMs: fullBootTimeoutMs, plan: { kind: "off" } };
    }
    const version = iosRuntimeVersionFromId(data.runtimeId);
    if (!supportsPersistentSlim(version)) {
      return { bootstatusTimeoutMs: fullBootTimeoutMs, plan: tooOld(data, version) };
    }
    // why: leasing serves no slim device then, so nothing should come here; a full simulator instead would be the quiet fallback ADR 0133 §4 rules out.
    if (slimming.unavailable !== undefined) {
      throw new DriverCrashError(`the simulator cannot be slimmed: ${slimming.unavailable}`);
    }
    return { bootstatusTimeoutMs: slimBootTimeoutMs, plan: { kind: "apply", slimming } };
  }

  /** why: ADR 0105 §4: whether this worker's slim boot turns a service of these needs off, which a ready simulator has already. */
  turnsOff(needs: readonly string[]): boolean {
    return this.#options.slimming?.turnsOff(needs) ?? false;
  }

  /** why: before the boot turn: the write may take a while and needs no turn, and the settings file is read once, at the boot. */
  async write(
    udid: string,
    plan: SlimPlan,
    lease: {
      readonly except?: readonly string[] | undefined;
      readonly needs?: readonly string[] | undefined;
    },
  ): Promise<SlimWrite | undefined> {
    if (plan.kind !== "apply") return undefined;
    try {
      return await plan.slimming.write({
        deviceSet: this.#options.deviceSet,
        except: lease.except ?? [],
        needs: lease.needs ?? [],
        settingsFile: join(this.#overridesFolder(udid), OVERRIDES_FILE_NAME),
        udid,
      });
    } catch (error: unknown) {
      throw new DriverCrashError(`the simulator cannot be slimmed: ${errorMessage(error)}`);
    }
  }

  async settle(
    device: DriverDevice,
    data: IosDriverData,
    plan: SlimPlan,
    write: SlimWrite | undefined,
  ): Promise<DriverDevice> {
    if (plan.kind === "skip") this.#skipped(device, plan.reason, plan.detail);
    if (write === undefined) return asIs(device, data, "full");
    const outcome = await write.check();
    if (outcome.kind === "refused") throw new KeptCategoriesError(outcome.detail);
    if (outcome.kind === "slimmed") {
      this.#options.onSlimmed?.({
        address: data.udid,
        categories: write.categories,
        deviceId: device.deviceId,
        durationMs: outcome.durationMs,
        simslimVersion: write.version,
      });
      return asIs(device, data, "slim");
    }
    if (outcome.detail !== undefined) this.#skipped(device, "apply-failed", outcome.detail);
    return asIs(device, data, outcome.kind);
  }

  #skipped(device: DriverDevice, reason: SlimSkippedFact["reason"], detail: string): void {
    this.#options.onSlimSkipped?.({ deviceId: device.deviceId, detail, reason });
  }

  #overridesFolder(udid: string): string {
    return join(this.#options.overridesRoot, `${OVERRIDES_FOLDER_PREFIX}${udid}`);
  }

  // why: simctl delete leaves the folder behind; a failed removal must not fail a destroy that
  // already deleted the simulator.
  async removeOverrides(udid: string): Promise<void> {
    try {
      await this.#options.filesystem.rm(this.#overridesFolder(udid));
    } catch (error: unknown) {
      this.#options.logger?.warn(
        `could not remove the launchd overrides folder of ${udid}: ${errorMessage(error)}`,
      );
    }
  }
}

function asIs(device: DriverDevice, data: IosDriverData, mode: DeviceMode): DriverDevice {
  return {
    address: data.udid,
    deviceId: device.deviceId,
    driverData: device.driverData,
    mode,
  };
}

export function supportsPersistentSlim(version: readonly [number, number] | undefined): boolean {
  if (version === undefined) {
    return false;
  }
  const [major, minor] = version;
  return major > 18 || (major === 18 && minor >= 5);
}

function tooOld(data: IosDriverData, version: readonly [number, number] | undefined): SlimPlan {
  return version === undefined
    ? {
        detail: `runtimeId "${data.runtimeId}" does not parse to an iOS version`,
        kind: "skip",
        reason: "unknown-runtime",
      }
    : {
        detail: `iOS ${String(version[0])}.${String(version[1])} is below the 18.5 persistent-override floor`,
        kind: "skip",
        reason: "runtime-too-old",
      };
}
