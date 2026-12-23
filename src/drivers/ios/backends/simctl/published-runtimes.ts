import type { Clock } from "../../../../ports/clock/index.js";
import type { PublishedListReader } from "../../../../ports/http/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import {
  bytesOrEstimate,
  type ComponentBytes,
  isPlausibleSize,
  PublishedList,
  withinReadTime,
} from "../../../published-list.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import { compareVersions, isReleaseOf, LATEST_COMPONENT } from "./runtime-versions.js";
import { isRecord } from "./simctl-parse.js";

/** why: not documented by Apple; Xcode's own `DVTFoundation` names the same address (ADR 0148). */
export const IOS_RUNTIME_LIST_URL =
  "https://devimages-cdn.apple.com/downloads/xcode/simulators/index2.dvtdownloadableindex";

// why: the largest runtime measured on 2026-12-23 (iOS 26.5, 9.9 GiB), rounded up.
const IOS_RUNTIME_ESTIMATE_BYTES = 10 * 1024 ** 3;

const PLUTIL_TIMEOUT_MS = 5_000;
const PLUTIL_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const SDK_VERSION_TIMEOUT_MS = 10_000;
const VERSION = /^\d{1,3}(?:\.\d{1,3}){1,2}$/;

interface PublishedRuntime {
  readonly version: string;
  readonly bytes: number;
}

export interface PublishedRuntimesOptions {
  readonly clock: Clock;
  readonly logger: Logger | undefined;
  readonly processRunner: ProcessRunner;
  /** why: with none given nothing is read and every size is the estimate. */
  readonly reader: PublishedListReader | undefined;
}

/** why: the part of the simulator backend (ADR 0063) that reads what Apple publishes about its simulator runtimes (ADR 0148). */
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
      return bytesOf(await this.#list.rows(signal), component);
    }
    const [runtimes, sdkVersion] = await Promise.all([
      this.#list.rows(signal),
      this.#sdkVersion(signal),
    ]);
    // why: `xcodebuild` fetches what its own SDK runs, which can be older than the newest in the list.
    return runtimes
      .filter(
        ({ version }) =>
          compareVersions(version, sdkVersion) <= 0 || isReleaseOf(version, sdkVersion),
      )
      .toSorted((left, right) => compareVersions(right.version, left.version))[0]?.bytes;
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

/** why: a bare major (`18`) is whichever release Apple serves for it, so the largest one of that major is the safe size. */
function bytesOf(runtimes: readonly PublishedRuntime[], component: string): number | undefined {
  const sizes = runtimes
    .filter(({ version }) =>
      component.includes(".") ? version === component : isReleaseOf(version, component),
    )
    .map(({ bytes }) => bytes);
  return sizes.length === 0 ? undefined : Math.max(...sizes);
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
 * developer site. A version with two downloads (arm64 and universal) counts as the larger.
 */
function publishedRuntimes(list: unknown): readonly PublishedRuntime[] {
  if (!isRecord(list) || !Array.isArray(list.downloadables)) {
    throw new Error("Apple's list holds no downloads");
  }
  const largest = new Map<string, number>();
  for (const row of list.downloadables as readonly unknown[]) {
    const runtime = publishedRuntime(row);
    if (runtime === undefined) continue;
    largest.set(runtime.version, Math.max(runtime.bytes, largest.get(runtime.version) ?? 0));
  }
  if (largest.size === 0) throw new Error("Apple's list holds no iOS runtime Simlock can read");
  return [...largest].map(([version, bytes]) => ({ bytes, version }));
}

function publishedRuntime(row: unknown): PublishedRuntime | undefined {
  if (!isRecord(row) || !isRecord(row.simulatorVersion)) return undefined;
  const { version } = row.simulatorVersion;
  if (typeof version !== "string" || !VERSION.test(version)) return undefined;
  if (row.platform !== "com.apple.platform.iphoneos" || row.downloadMethod !== "mobileAsset") {
    return undefined;
  }
  if (row.name !== `iOS ${version} Simulator Runtime`) return undefined;
  return isPlausibleSize(row.fileSize, 1) ? { bytes: row.fileSize, version } : undefined;
}
