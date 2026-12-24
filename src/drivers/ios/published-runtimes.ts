import type { Clock } from "../../ports/clock/index.js";
import type { PublishedListReader } from "../../ports/http/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import {
  bytesOrEstimate,
  type ComponentBytes,
  isPlausibleSize,
  MAX_OFFERED,
  PublishedList,
  withinReadTime,
} from "../published-list.js";
import { errorMessage } from "../../shared/error-message/index.js";
import {
  belowDownloadFloor,
  compareVersions,
  isReleaseOf,
  LATEST_COMPONENT,
} from "./runtime-versions.js";
import { isRecord } from "./simctl-parse.js";

/** why: not documented by Apple; Xcode's own `DVTFoundation` names the same address (ADR 0148). */
export const IOS_RUNTIME_LIST_URL =
  "https://devimages-cdn.apple.com/downloads/xcode/simulators/index2.dvtdownloadableindex";

// why: the largest runtime measured on 2026-12-23 (iOS 26.5, 9.9 GiB), rounded up.
export const IOS_RUNTIME_ESTIMATE_BYTES = 10 * 1024 ** 3;

const PLUTIL_TIMEOUT_MS = 5_000;
const PLUTIL_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const SDK_VERSION_TIMEOUT_MS = 10_000;
const HOST_VERSION_TIMEOUT_MS = 10_000;
const VERSION = /^\d{1,3}(?:\.\d{1,3}){1,2}$/;
/** why: with the SDK of this Xcode, `xcodebuild` was seen to refuse the rows that name no architecture (iOS 18) and to fetch the arm64 image on Apple silicon where a version also has a universal one. An older Xcode is untested: it is offered those rows, and the larger image is counted. */
const GOES_BY_ARCHITECTURE_SINCE = "27.0";
const REQUIREMENTS = [
  "minXcodeVersion",
  "maxXcodeVersion",
  "minHostVersion",
  "maxHostVersion",
] as const;

type Requirements = Readonly<Partial<Record<(typeof REQUIREMENTS)[number], string>>>;

interface PublishedRuntime {
  readonly version: string;
  readonly bytes: number;
  /** why: absent when Apple names none, as for iOS 18. */
  readonly architectures?: readonly string[];
  readonly requirements: Requirements;
}

/** why: `runtimes` is every release this machine runs, newest first; `unreadable` says why Apple's list gave none, and then only the SDK's own version is known. */
export type RunnableRuntimes = { readonly sdkVersion: string } & (
  | { readonly runtimes: readonly { readonly version: string; readonly bytes: number }[] }
  | { readonly unreadable: string }
);

export interface PublishedRuntimesOptions {
  readonly clock: Clock;
  /** why: Node's name for the CPU (`arm64`, `x64`): Apple lists some runtimes for Apple silicon only. Absent: no runtime is left out for its CPU, and each has its largest size. */
  readonly hostArch?: string | undefined;
  readonly logger: Logger | undefined;
  readonly processRunner: ProcessRunner;
  /** why: with none given nothing is read and every size is the estimate. */
  readonly reader: PublishedListReader | undefined;
}

/** why: the part of IosSimctlDriver (ADR 0063) that reads what Apple publishes about its simulator runtimes (ADR 0148). */
export class PublishedRuntimes {
  readonly #list: PublishedList<readonly PublishedRuntime[]> | undefined;

  constructor(private readonly options: PublishedRuntimesOptions) {
    const { clock, processRunner, reader } = options;
    if (reader === undefined) return;
    this.#list = new PublishedList({
      clock,
      parse: async (body, signal) =>
        publishedRuntimes(await fromPlist(processRunner, body, signal)),
      reader,
      url: IOS_RUNTIME_LIST_URL,
    });
  }

  installBytes(component: string, signal: AbortSignal): Promise<ComponentBytes> {
    return bytesOrEstimate({
      clock: this.options.clock,
      component: `ios ${component}`,
      estimateBytes: IOS_RUNTIME_ESTIMATE_BYTES,
      logger: this.options.logger,
      read: (bounded) => this.#listedBytes(component, bounded),
      signal,
    });
  }

  /**
   * why: the release `latest` or a bare major means, so one that is installed is found before its size
   * is asked for. The SDK names `latest` with no list read. Nothing local says which release of a
   * major is the newest, so that one is the newest listed. `undefined` when it cannot be read.
   */
  async releaseOf(component: string, signal: AbortSignal): Promise<string | undefined> {
    const { clock, logger } = this.options;
    try {
      return await withinReadTime({
        clock,
        read: (bounded) =>
          component === LATEST_COMPONENT
            ? this.#sdkVersion(bounded)
            : this.#newestListed(component, bounded),
        signal,
      });
    } catch (error: unknown) {
      logger?.warn("Which release a component means could not be read", {
        component: `ios ${component}`,
        reason: errorMessage(error),
      });
      return undefined;
    }
  }

  /** why: rejects when Xcode names no SDK version, since nothing then says which of Apple's versions this Mac runs. */
  async runnable(signal: AbortSignal): Promise<RunnableRuntimes> {
    const { clock, logger } = this.options;
    const [sdkVersion, listed] = await Promise.all([
      withinReadTime({ clock, read: (bounded) => this.#sdkVersion(bounded), signal }),
      withinReadTime({ clock, read: (bounded) => this.#rows(bounded), signal }).catch(
        (error: unknown) => errorMessage(error),
      ),
    ]);
    if (typeof listed === "string") {
      logger?.warn("Apple's list of simulator runtimes could not be read", { reason: listed });
      return { sdkVersion, unreadable: listed };
    }
    const candidates = listed.filter(
      (runtime) =>
        runsOnSdk(runtime.version, sdkVersion) &&
        isOfferedTo(runtime, this.options.hostArch, sdkVersion) &&
        !belowDownloadFloor(runtime.version),
    );
    const meets = await this.#requirementCheck(candidates, signal);
    const versions = new Set(candidates.filter(meets).map(({ version }) => version));
    return {
      runtimes: [...versions]
        .toSorted((left, right) => compareVersions(right, left))
        .slice(0, MAX_OFFERED)
        .map((version) => ({
          bytes: bytesOf(listed, version, this.#fetchesArm64(sdkVersion)) ?? 0,
          version,
        })),
      sdkVersion,
    };
  }

  #fetchesArm64(sdkVersion: string | undefined): boolean {
    return (
      this.options.hostArch === "arm64" &&
      sdkVersion !== undefined &&
      goesByArchitecture(sdkVersion)
    );
  }

  #rows(signal: AbortSignal): Promise<readonly PublishedRuntime[]> {
    if (this.#list === undefined) throw new Error("this worker reads no published list");
    return this.#list.rows(signal);
  }

  /** why: Xcode and macOS are asked for their versions only when a row depends on them, and a row whose need cannot be checked is left out. */
  async #requirementCheck(
    runtimes: readonly PublishedRuntime[],
    signal: AbortSignal,
  ): Promise<(runtime: PublishedRuntime) => boolean> {
    if (runtimes.every(({ requirements }) => Object.keys(requirements).length === 0)) {
      return () => true;
    }
    const [xcode, host] = await Promise.all([
      this.#hostVersion("xcodebuild", ["-version"], /^Xcode (\d+(?:\.\d+){0,2})$/m, signal),
      this.#hostVersion("sw_vers", ["-productVersion"], /^(\d+(?:\.\d+){0,2})$/m, signal),
    ]);
    return ({ requirements }) =>
      within(xcode, requirements.minXcodeVersion, requirements.maxXcodeVersion) &&
      within(host, requirements.minHostVersion, requirements.maxHostVersion);
  }

  async #hostVersion(
    command: string,
    args: readonly string[],
    pattern: RegExp,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const { logger, processRunner } = this.options;
    try {
      const options = { signal, timeoutMs: HOST_VERSION_TIMEOUT_MS };
      const result = await processRunner.run(command, args, options);
      return result.code === 0 ? pattern.exec(result.stdout)?.[1] : undefined;
    } catch (error: unknown) {
      logger?.warn("A version of this Mac's tools could not be read", {
        command,
        reason: errorMessage(error),
      });
      return undefined;
    }
  }

  async #newestListed(major: string, signal: AbortSignal): Promise<string | undefined> {
    const runtimes = (await this.#list?.rows(signal)) ?? [];
    return runtimes
      .map(({ version }) => version)
      .filter((version) => isReleaseOf(version, major))
      .toSorted(compareVersions)
      .at(-1);
  }

  async #listedBytes(component: string, signal: AbortSignal): Promise<number | undefined> {
    if (this.#list === undefined) return undefined;
    if (component !== LATEST_COMPONENT) {
      const rows = await this.#list.rows(signal);
      const largest = bytesOf(rows, component, false);
      // why: Xcode is asked only when its version changes the size.
      if (largest === bytesOf(rows, component, true)) return largest;
      const sdk = await this.#sdkVersion(signal).catch(() => undefined);
      return bytesOf(rows, component, this.#fetchesArm64(sdk));
    }
    const [runtimes, sdkVersion] = await Promise.all([
      this.#list.rows(signal),
      this.#sdkVersion(signal),
    ]);
    // why: `xcodebuild` fetches what its own SDK runs, which can be older than the newest in the list.
    const newest = runtimes
      .map(({ version }) => version)
      .filter((version) => runsOnSdk(version, sdkVersion))
      .toSorted(compareVersions)
      .at(-1);
    return newest === undefined
      ? undefined
      : bytesOf(runtimes, newest, this.#fetchesArm64(sdkVersion));
  }

  async #sdkVersion(signal: AbortSignal): Promise<string> {
    const result = await this.options.processRunner.run(
      "xcodebuild",
      ["-version", "-sdk", "iphonesimulator", "SDKVersion"],
      { signal, timeoutMs: SDK_VERSION_TIMEOUT_MS },
    );
    const version = result.stdout.trim();
    if (result.code !== 0 || !VERSION.test(version)) {
      throw new Error("xcodebuild named no simulator SDK version");
    }
    return version;
  }
}

function runsOnSdk(version: string, sdkVersion: string): boolean {
  return compareVersions(version, sdkVersion) <= 0 || isReleaseOf(version, sdkVersion);
}

function goesByArchitecture(sdkVersion: string): boolean {
  return compareVersions(sdkVersion, GOES_BY_ARCHITECTURE_SINCE) >= 0;
}

function isOfferedTo(
  { architectures }: PublishedRuntime,
  hostArch: string | undefined,
  sdkVersion: string,
): boolean {
  if (architectures === undefined) return !goesByArchitecture(sdkVersion);
  return (
    hostArch === undefined || architectures.includes(hostArch === "arm64" ? "arm64" : "x86_64")
  );
}

function within(
  version: string | undefined,
  min: string | undefined,
  max: string | undefined,
): boolean {
  if (min === undefined && max === undefined) return true;
  if (version === undefined) return false;
  return (
    (min === undefined || compareNumbers(version, min) >= 0) &&
    (max === undefined || compareNumbers(version, max) <= 0)
  );
}

/** why: Apple writes `27.1.0` where Xcode says `27.1`, and `compareVersions` keeps those two apart. */
function compareNumbers(left: string, right: string): number {
  const withoutZeros = (version: string): string => version.replace(/(?:\.0+)+$/, "");
  return compareVersions(withoutZeros(left), withoutZeros(right));
}

/** why: a bare major (`18`) is whichever release Apple serves for it, so the largest one of that major is the safe size. */
function bytesOf(
  runtimes: readonly PublishedRuntime[],
  component: string,
  fetchesArm64: boolean,
): number | undefined {
  const named = runtimes.filter(({ version }) =>
    component.includes(".") ? version === component : isReleaseOf(version, component),
  );
  const forArm64 = new Set(named.filter(isArm64Only).map(({ version }) => version));
  const sizes = named
    .filter((row) => !fetchesArm64 || isArm64Only(row) || !forArm64.has(row.version))
    .map(({ bytes }) => bytes);
  return sizes.length === 0 ? undefined : Math.max(...sizes);
}

function isArm64Only({ architectures }: PublishedRuntime): boolean {
  return architectures?.length === 1 && architectures[0] === "arm64";
}

/** why: `plutil` ships with macOS. The list goes in on stdin, so its text is never part of a command and is not written to disk. */
async function fromPlist(
  processRunner: ProcessRunner,
  body: Uint8Array,
  signal: AbortSignal,
): Promise<unknown> {
  const result = await processRunner.run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    input: Buffer.from(body).toString("utf8"),
    maxStdoutBytes: PLUTIL_MAX_OUTPUT_BYTES,
    signal,
    timeoutMs: PLUTIL_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new Error("Apple's list is not a property list");
  return JSON.parse(result.stdout) as unknown;
}

/**
 * why: ADR 0148 §4: every row is a claim, and one that is not exactly as expected is left out. Only a
 * release is named `iOS <version> Simulator Runtime`; a beta or a release candidate says so in its
 * name. `xcodebuild` fetches a `mobileAsset` row only: it refused iOS 17.5, listed for the
 * developer site. A version with two downloads (arm64 and universal) keeps both rows. A row that names no architecture is kept too: whether it is offered depends on the Xcode.
 */
function publishedRuntimes(list: unknown): readonly PublishedRuntime[] {
  if (!isRecord(list) || !Array.isArray(list.downloadables)) {
    throw new Error("Apple's list holds no downloads");
  }
  const runtimes = (list.downloadables as readonly unknown[])
    .map(publishedRuntime)
    .filter((runtime) => runtime !== undefined);
  if (runtimes.length === 0) throw new Error("Apple's list holds no iOS runtime Simlock can read");
  return runtimes;
}

function publishedRuntime(row: unknown): PublishedRuntime | undefined {
  if (!isRecord(row) || !isRecord(row.simulatorVersion)) return undefined;
  const { version } = row.simulatorVersion;
  if (typeof version !== "string" || !VERSION.test(version)) return undefined;
  if (!isReleaseXcodeDownloads(row, version)) return undefined;
  const needs = publishedNeeds(row);
  if (needs === undefined || !isPlausibleSize(row.fileSize, 1)) return undefined;
  return { ...needs, bytes: row.fileSize, version };
}

function isReleaseXcodeDownloads(row: Readonly<Record<string, unknown>>, version: string): boolean {
  return (
    row.platform === "com.apple.platform.iphoneos" &&
    row.downloadMethod === "mobileAsset" &&
    row.name === `iOS ${version} Simulator Runtime`
  );
}

/** why: what a machine must be to run the row; `undefined` for a need Simlock cannot read, whose row is then left out. */
function publishedNeeds({
  architectures,
  hostRequirements,
}: Readonly<Record<string, unknown>>):
  | Pick<PublishedRuntime, "architectures" | "requirements">
  | undefined {
  const requirements = publishedRequirements(hostRequirements);
  if (requirements === undefined) return undefined;
  if (architectures === undefined) return { requirements };
  return isNameList(architectures) ? { architectures, requirements } : undefined;
}

function isNameList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function publishedRequirements(value: unknown): Requirements | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) return undefined;
  const named = REQUIREMENTS.filter((name) => value[name] !== undefined).map(
    (name) => [name, value[name]] as const,
  );
  return named.every(([, version]) => typeof version === "string" && VERSION.test(version))
    ? (Object.fromEntries(named) as Requirements)
    : undefined;
}
