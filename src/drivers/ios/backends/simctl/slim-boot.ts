import { join } from "node:path";
import {
  KeptCategoriesError,
  type DriverDevice,
  type DeviceMode,
} from "../../../../driver-api/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { Logger } from "../../../../ports/logging/index.js";

import { Simctl } from "./simctl.js";

import { iosRuntimeVersionFromId } from "./runtime-version.js";

import type { SimctlDriverConfig } from "./definition.js";
import { labelsFor, overridesFor, resolveSlimCategories, slimSignature } from "./slim-labels.js";
import { assertKeptEnabled, splitByExcept } from "./slim-except.js";
import { labelsOfFeatures } from "./slim-features.js";

import { parseOverridesPlist, parsePrintDisabled, renderOverridesPlist } from "./slim-overrides.js";
import { type IosDriverData } from "./simulator-data.js";
import { errorMessage } from "../../../../shared/error-message/index.js";

// why: ADR 0060 §2: simslim's limit for a simulator just after its first boot.
const READBACK_TIMEOUT_MS = 120_000;
const OVERRIDES_FILE_NAME = "disabled.plist";
// why: ADR 0083 S2: the names the worker's `include` and `exclude` held at the last write.
const RECORD_FILE_NAME = "simlock-managed.json";
export const DEFAULT_OVERRIDES_ROOT = "/private/var/tmp";
const OVERRIDES_FOLDER_PREFIX = "com.apple.CoreSimulator.SimDevice.";

export interface SlimmedFact {
  readonly deviceId: string;
  readonly address: string;
  readonly categories: readonly string[];
  readonly labelCount: number;
  readonly durationMs: number;
  readonly signature: string;
  readonly unknownLabels: readonly string[];
}

export interface SlimSkippedFact {
  readonly deviceId: string;
  readonly reason: "runtime-too-old" | "unknown-runtime" | "apply-failed";
  readonly detail: string;
}

export type SlimOptions = SimctlDriverConfig["slim"];

type SlimWrite =
  | { readonly kind: "no-categories"; readonly detail: string }
  | {
      readonly kind: "written";
      readonly resolved: ReturnType<typeof resolveSlimCategories>;
      readonly wanted: ReadonlyMap<string, boolean>;
      readonly keptLabels: readonly string[];
      readonly startedAt: number;
      readonly writeError: string | undefined;
      readonly unconfigured: string | undefined;
    };

type SlimPlan =
  | { readonly kind: "off" }
  | { readonly kind: "skip"; readonly reason: SlimSkippedFact["reason"]; readonly detail: string }
  | { readonly kind: "apply"; readonly slim: SlimOptions };

interface SlimBootOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly fullBootTimeoutMs: number;
  readonly logger: Logger | undefined;
  readonly onSlimmed: ((fact: SlimmedFact) => void) | undefined;
  readonly onSlimSkipped: ((fact: SlimSkippedFact) => void) | undefined;
  readonly overridesRoot: string;
  readonly simctl: Simctl;
  readonly slim: SlimOptions | undefined;
}

/** why: the part of SimctlBackend (ADR 0060) that writes a simulator's launchd overrides so its managed services stay off, reads them back after the boot, and copies or removes them with the simulator. */
export class SlimBoot {
  readonly #clock: Clock;
  readonly #filesystem: Filesystem;
  readonly #fullBootTimeoutMs: number;
  readonly #logger: Logger | undefined;
  readonly #onSlimmed: ((fact: SlimmedFact) => void) | undefined;
  readonly #onSlimSkipped: ((fact: SlimSkippedFact) => void) | undefined;
  readonly #overridesRoot: string;
  readonly #simctl: Simctl;
  readonly #slim: SlimOptions | undefined;

  constructor(options: SlimBootOptions) {
    this.#clock = options.clock;
    this.#filesystem = options.filesystem;
    this.#fullBootTimeoutMs = options.fullBootTimeoutMs;
    this.#logger = options.logger;
    this.#onSlimmed = options.onSlimmed;
    this.#onSlimSkipped = options.onSlimSkipped;
    this.#overridesRoot = options.overridesRoot;
    this.#simctl = options.simctl;
    this.#slim = options.slim;
  }

  plan(
    data: IosDriverData,
    options: { readonly purpose: "prepare" | "recover"; readonly mode: DeviceMode },
  ): { readonly plan: SlimPlan; readonly bootstatusTimeoutMs: number } {
    return planSlimBoot(data, this.#slim, this.#fullBootTimeoutMs, options);
  }

  /** why: ADR 0105 §4: whether this worker's slim boot writes a service of these needs off, which a ready simulator has already. */
  turnsOff(needs: readonly string[]): boolean {
    if (this.#slim === undefined) return false;
    const baseline = overridesFor(resolveSlimCategories(this.#slim.categories).categories, [], {
      exclude: this.#slim.exclude ?? [],
      include: this.#slim.include ?? [],
      recorded: [],
    });
    return labelsOfFeatures(needs).some((label) => baseline.get(label) === true);
  }

  async settle(
    device: DriverDevice,
    data: IosDriverData,
    plan: SlimPlan,
    write: SlimWrite | undefined,
  ): Promise<DriverDevice> {
    if (plan.kind === "skip") {
      this.#onSlimSkipped?.({
        deviceId: device.deviceId,
        detail: plan.detail,
        reason: plan.reason,
      });
    }

    if (write === undefined) {
      return this.#asIs(device, data, "full");
    }
    if (write.kind === "no-categories") {
      return this.#skipApply(device, data, write.detail, "full");
    }

    return this.#readBack(device, data, write);
  }

  /** why: ADR 0060 §1: the slim file is in place before the copy's first boot, so the copy boots with what the seed was given. */
  async copyOverrides(seedUdid: string, copyUdid: string): Promise<void> {
    const from = join(this.#overridesFolder(seedUdid), OVERRIDES_FILE_NAME);
    try {
      if (!(await this.#filesystem.exists(from))) return;
      await this.#filesystem.mkdirp(this.#overridesFolder(copyUdid), { mode: 0o700 });
      await this.#filesystem.copyFile(
        from,
        join(this.#overridesFolder(copyUdid), OVERRIDES_FILE_NAME),
      );
      const record = join(this.#overridesFolder(seedUdid), RECORD_FILE_NAME);
      if (await this.#filesystem.exists(record)) {
        await this.#filesystem.copyFile(
          record,
          join(this.#overridesFolder(copyUdid), RECORD_FILE_NAME),
        );
      }
    } catch (error: unknown) {
      this.#logger?.warn(
        `could not copy the launchd overrides of seed ${seedUdid} to ${copyUdid}: ${errorMessage(error)}`,
      );
    }
  }

  #asIs(device: DriverDevice, data: IosDriverData, mode: DeviceMode): DriverDevice {
    return {
      address: data.udid,
      deviceId: device.deviceId,
      driverData: device.driverData,
      mode,
    };
  }

  async writeOverrides(
    udid: string,
    slim: SlimOptions,
    except: readonly string[] = [],
    needs: readonly string[] = [],
  ): Promise<SlimWrite> {
    const configured = resolveSlimCategories(slim.categories);
    const { kept, resolved } = splitByExcept(configured, except);
    const folder = this.#overridesFolder(udid);
    const include = slim.include ?? [];
    const exclude = slim.exclude ?? [];
    const names = [...new Set([...include, ...exclude])].sort();
    const recorded = await this.#readRecord(join(folder, RECORD_FILE_NAME));
    const noCategories = configured.categories.length === 0;
    const noCategoriesDetail = `none of the configured slim categories (${(slim.categories ?? []).join(", ")}) are known`;
    // why: a name the worker dropped is still written back on (ADR 0083 §5), so a record or a name keeps the write going even with no category.
    if (noCategories && names.length === 0 && recorded.length === 0) {
      return { detail: noCategoriesDetail, kind: "no-categories" };
    }

    const startedAt = this.#clock.now();
    const named = { exclude, include, recorded };
    const needed = labelsOfFeatures(needs);
    // why: a need the worker would turn off is kept and read back strictly; a met need is neither (ADR 0105 §3).
    const turnedOff = overridesFor(resolved.categories, kept, named);
    const keptLabels = [
      ...new Set([...labelsFor(kept), ...needed.filter((label) => turnedOff.get(label) === true)]),
    ].sort();
    const wanted = overridesFor(resolved.categories, kept, named, needed);
    const writeError = await this.#tryWriteFiles(folder, wanted, { names, recorded });
    // why: no category and no `exclude` is the unconfigured case, which logs its skip as before (ADR 0083 §4).
    const unconfigured = noCategories && exclude.length === 0 ? noCategoriesDetail : undefined;
    return { keptLabels, kind: "written", resolved, startedAt, unconfigured, wanted, writeError };
  }

  async #tryWriteFiles(
    folder: string,
    wanted: ReadonlyMap<string, boolean>,
    record: { readonly names: readonly string[]; readonly recorded: readonly string[] },
  ): Promise<string | undefined> {
    try {
      await this.#writeFiles(folder, wanted, record);
      return undefined;
    } catch (error: unknown) {
      return `could not write the launchd overrides file: ${errorMessage(error)}`;
    }
  }

  // why: the plist first, then the record: a restart between them leaves the old record, which still lists every name the plist may hold off (ADR 0083 S2).
  async #writeFiles(
    folder: string,
    wanted: ReadonlyMap<string, boolean>,
    record: { readonly names: readonly string[]; readonly recorded: readonly string[] },
  ): Promise<void> {
    const file = join(folder, OVERRIDES_FILE_NAME);
    const existing = await this.#readOverrides(file);
    const merged = new Map([...existing, ...wanted]);
    if (!sameEntries(existing, merged)) {
      await this.#filesystem.mkdirp(folder, { mode: 0o700 });
      await this.#filesystem.writeFileAtomic(file, renderOverridesPlist(merged), { mode: 0o644 });
    }
    if (JSON.stringify(record.names) !== JSON.stringify(record.recorded)) {
      await this.#filesystem.mkdirp(folder, { mode: 0o700 });
      await this.#filesystem.writeFileAtomic(
        join(folder, RECORD_FILE_NAME),
        JSON.stringify(record.names),
        { mode: 0o644 },
      );
    }
  }

  // why: ADR 0083 S2: a record that is missing or cannot be read as a list of strings is an empty one, so an old simulator or a damaged file never fails a boot.
  async #readRecord(file: string): Promise<readonly string[]> {
    try {
      if (!(await this.#filesystem.exists(file))) return [];
      const parsed: unknown = JSON.parse(await this.#filesystem.readFile(file));
      if (Array.isArray(parsed) && parsed.every((name) => typeof name === "string")) {
        return parsed as string[];
      }
      throw new Error("it is not a list of strings");
    } catch (error: unknown) {
      this.#logger?.warn(
        `could not read the record of named services ${file}: ${errorMessage(error)}`,
      );
      return [];
    }
  }

  async #readOverrides(file: string): Promise<ReadonlyMap<string, boolean>> {
    if (!(await this.#filesystem.exists(file))) return new Map();
    const parsed = parseOverridesPlist(await this.#filesystem.readFile(file));
    if (parsed === undefined)
      throw new Error("the existing file is not a property list dictionary");
    return parsed;
  }

  #overridesFolder(udid: string): string {
    return join(this.#overridesRoot, `${OVERRIDES_FOLDER_PREFIX}${udid}`);
  }

  async #readBack(
    device: DriverDevice,
    data: IosDriverData,
    write: Extract<SlimWrite, { readonly kind: "written" }>,
  ): Promise<DriverDevice> {
    if (write.keptLabels.length > 0 && write.writeError !== undefined) {
      throw new KeptCategoriesError(write.writeError);
    }
    // why: ADR 0083 §4: with no label written off the device is `full` whatever a readback would say, so none is run unless a kept category needs it.
    if (write.keptLabels.length === 0 && !writesOff(write)) {
      return this.#unreadFull(device, data, write);
    }
    const outcome = await this.#simctl.invoke(
      ["spawn", data.udid, "launchctl", "print-disabled", "system"],
      READBACK_TIMEOUT_MS,
    );
    const details = write.writeError === undefined ? [] : [write.writeError];

    if (outcome.kind === "timed-out" || outcome.result.code !== 0) {
      details.push(`could not read back the launchd overrides: ${readBackFailure(outcome)}`);
      if (write.keptLabels.length > 0) throw new KeptCategoriesError(details.join("; "));
      return this.#skipApply(device, data, details.join("; "), "slim");
    }
    return this.#judgeReadBack(device, data, write, details, outcome.result.stdout);
  }

  #unreadFull(
    device: DriverDevice,
    data: IosDriverData,
    write: Extract<SlimWrite, { readonly kind: "written" }>,
  ): DriverDevice {
    const detail = [write.unconfigured, write.writeError].filter((part) => part !== undefined);
    return detail.length === 0
      ? this.#asIs(device, data, "full")
      : this.#skipApply(device, data, detail.join("; "), "full");
  }

  #judgeReadBack(
    device: DriverDevice,
    data: IosDriverData,
    write: Extract<SlimWrite, { readonly kind: "written" }>,
    details: string[],
    stdout: string,
  ): DriverDevice {
    const read = parsePrintDisabled(stdout);
    assertKeptEnabled(write.keptLabels, read);
    const mismatched = [...write.wanted.keys()]
      .sort()
      .filter((label) => (read.get(label) ?? false) !== write.wanted.get(label));
    if (mismatched.length > 0) {
      details.push(
        `${String(mismatched.length)} of ${String(write.wanted.size)} managed labels did not read back as written at boot; first: ${mismatched[0] ?? ""}`,
      );
      return this.#skipApply(device, data, details.join("; "), "full");
    }
    if (details.length > 0) {
      return this.#skipApply(device, data, details.join("; "), "slim");
    }

    // why: nothing written off (an except list naming the whole slim set, or an include covering it) slims nothing: full, no `device.slimmed` (ADR 0083 §4).
    if (!writesOff(write)) return this.#asIs(device, data, "full");
    this.#reportSlimmed(device, data, write);
    return this.#asIs(device, data, "slim");
  }

  #reportSlimmed(
    device: DriverDevice,
    data: IosDriverData,
    write: Extract<SlimWrite, { readonly kind: "written" }>,
  ): void {
    this.#onSlimmed?.({
      address: data.udid,
      categories: write.resolved.categories.map((category) => category.name),
      deviceId: device.deviceId,
      durationMs: this.#clock.now() - write.startedAt,
      labelCount: [...write.wanted.values()].filter(Boolean).length,
      signature: slimSignature(write.resolved.categories),
      unknownLabels: [...write.resolved.unknown],
    });
  }

  #skipApply(
    device: DriverDevice,
    data: IosDriverData,
    detail: string,
    mode: DeviceMode,
  ): DriverDevice {
    this.#onSlimSkipped?.({ deviceId: device.deviceId, detail, reason: "apply-failed" });
    return this.#asIs(device, data, mode);
  }

  // why: simctl delete leaves the folder behind; a failed removal must not fail a destroy that
  // already deleted the simulator.
  async removeOverrides(udid: string): Promise<void> {
    try {
      await this.#filesystem.rm(this.#overridesFolder(udid));
    } catch (error: unknown) {
      this.#logger?.warn(
        `could not remove the launchd overrides folder of ${udid}: ${errorMessage(error)}`,
      );
    }
  }
}

export function supportsPersistentSlim(version: readonly [number, number] | undefined): boolean {
  if (version === undefined) {
    return false;
  }
  const [major, minor] = version;
  return major > 18 || (major === 18 && minor >= 5);
}

function planSlimBoot(
  data: IosDriverData,
  slim: SlimOptions | undefined,
  fullBootTimeoutMs: number,
  options: { readonly purpose: "prepare" | "recover"; readonly mode: DeviceMode },
): { readonly plan: SlimPlan; readonly bootstatusTimeoutMs: number } {
  if (options.purpose === "recover" || slim === undefined || options.mode !== "slim") {
    return { bootstatusTimeoutMs: fullBootTimeoutMs, plan: { kind: "off" } };
  }

  const version = iosRuntimeVersionFromId(data.runtimeId);
  if (!supportsPersistentSlim(version)) {
    return {
      bootstatusTimeoutMs: fullBootTimeoutMs,
      plan: {
        detail:
          version === undefined
            ? `runtimeId "${data.runtimeId}" does not parse to an iOS version`
            : `iOS ${String(version[0])}.${String(version[1])} is below the 18.5 persistent-override floor`,
        kind: "skip",
        reason: version === undefined ? "unknown-runtime" : "runtime-too-old",
      },
    };
  }

  return { bootstatusTimeoutMs: slim.bootTimeoutMs, plan: { kind: "apply", slim } };
}

function sameEntries(a: ReadonlyMap<string, boolean>, b: ReadonlyMap<string, boolean>): boolean {
  return a.size === b.size && [...a].every(([label, disabled]) => b.get(label) === disabled);
}

function readBackFailure(
  outcome:
    | { readonly kind: "timed-out" }
    | { readonly kind: "finished"; readonly result: { code: number | null; stderr: string } },
): string {
  return outcome.kind === "timed-out"
    ? `timed out after ${String(READBACK_TIMEOUT_MS)}ms`
    : `exit ${String(outcome.result.code)}: ${outcome.result.stderr.trim()}`;
}

function writesOff(write: Extract<SlimWrite, { readonly kind: "written" }>): boolean {
  return [...write.wanted.values()].some(Boolean);
}
