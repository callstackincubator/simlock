// why: what `simlock setup` reads, counts and installs of the versions a person ticked or a flag named.
// The two differ only in who answers, so what fits together and what a stop leaves is written once, here.
import type { ComponentAvailableOutput, SimlockAdminClient } from "../admin/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { PLATFORM_NAMES } from "./available-components.js";
import { connectDaemonClient } from "./connect.js";
import { HELD_SIGNALS } from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import { asOtherReleaseOfWorker, SETUP_AGAIN } from "./other-release.js";
import type { Platform } from "./setup-machine.js";
import type { CommandContext } from "./tree.js";

export const LATEST = "latest";

export interface Version {
  readonly platform: Platform;
  /** why: the text `component install` takes. */
  readonly version: string;
}

export type Offer = ComponentAvailableOutput["platforms"][number] & {
  /** why: what the worker downloads now, as the list names it. `disk.freeBytes` is already less what these need. */
  readonly installing: readonly string[];
};
export type Offers = readonly Offer[];
export type Offered = Offer["versions"][number];

export function nameOf({ platform, version }: Version): string {
  return `${PLATFORM_NAMES[platform]} ${version === LATEST ? "newest version" : version}`;
}

export function installByHand(context: CommandContext, { platform, version }: Version): string {
  return followUp(context, `component install ${platform} ${version}`);
}

export async function readOffers(context: CommandContext, stopped: AbortSignal): Promise<Offers> {
  const client = await connectDaemonClient(context.environment, context.token, { signal: stopped });
  const letGo = (): void => void client.close().catch(() => undefined);
  try {
    stopped.throwIfAborted();
    stopped.addEventListener("abort", letGo, { once: true });
    const { platforms } = await client.listAvailableComponents();
    // why: asked last, so a download that begins while the vendors' lists are read is seen here too.
    const { installs = [] } = await client.getStatus();
    return platforms.map((offer) => ({
      ...offer,
      installing: installs
        // why: the worker sets space aside when the download begins, not while an install waits.
        .filter(({ platform, state }) => platform === offer.platform && state === "downloading")
        .map(({ component }) => offeredAs(offer, component)?.version ?? component),
    }));
  } catch (error: unknown) {
    throw await asOtherReleaseOfWorker(context, error, SETUP_AGAIN);
  } finally {
    stopped.removeEventListener("abort", letGo);
    await client.close();
  }
}

/** why: only Xcode takes `26` for the newest release of it. Android's `36` is a version of its own. */
export function isBareMajor(platform: Platform, version: string): boolean {
  return platform === "ios" && /^\d+$/.test(version);
}

export function isReleaseOf(version: string, major: string): boolean {
  return version.startsWith(`${major}.`);
}

/** why: the list is newest first. `latest` is its first row, which may be there under its own version, and a bare major is the first row of that major. */
export function offeredAs(
  offer: Pick<Offer, "platform" | "versions"> | undefined,
  version: string,
): Offered | undefined {
  if (offer === undefined) return undefined;
  const { platform, versions } = offer;
  if (version === LATEST) return versions[0];
  return versions.find((row) =>
    isBareMajor(platform, version) ? isReleaseOf(row.version, version) : row.version === version,
  );
}

interface Need {
  readonly platform: Platform;
  readonly version: string;
  readonly bytes: number;
  readonly estimated: boolean;
  readonly disk: NonNullable<Offer["disk"]>;
}

/** why: which release of a bare major Xcode fetches is not known, so the largest one offered counts. The worker counts every release Apple lists, also those this Xcode does not run, so its own check can still ask for more. With no list a version is counted with the estimate, as the worker does. */
function sizeOf(
  offer: Offer,
  row: Offered | undefined,
  version: string,
): Pick<Need, "bytes" | "estimated"> | undefined {
  if (row === undefined) {
    // why: the estimate is that of an emulator image, whose name can be `36`, `36-ext19` or `Baklava`. A container image is named by a lowercase word, a dash and a level, and has a size of its own.
    if (offer.platform === "android" && /^[a-z]+-\d+(?:\.\d+)*$/.test(version)) return undefined;
    const bytes =
      offer.unavailable?.installBytes ??
      offer.versions.find(({ estimated }) => estimated)?.installBytes;
    return bytes === undefined ? undefined : { bytes, estimated: true };
  }
  const meant = isBareMajor(offer.platform, version)
    ? offer.versions.filter((one) => isReleaseOf(one.version, version))
    : [row];
  return {
    bytes: Math.max(...meant.map(({ installBytes }) => installBytes)),
    estimated: row.estimated,
  };
}

/** why: `undefined` for a version that needs no more space, and for one nobody knows the size of, which the worker counts by itself when it starts. */
function needOf(offers: Offers, { platform, version }: Version): Need | undefined {
  const offer = offers.find((entry) => entry.platform === platform);
  if (offer?.disk === undefined) return undefined;
  const row = offeredAs(offer, version);
  const exact = row?.version ?? version;
  if (row?.installed === true || offer.installing.includes(exact)) return undefined;
  const size = sizeOf(offer, row, version);
  return size && { platform, version: exact, disk: offer.disk, ...size };
}

export interface DiskUse {
  readonly bytes: Readonly<Record<Platform, number>>;
  readonly total: number;
  readonly estimated: boolean;
  readonly freeBytes: number;
  readonly keepFreeBytes: number;
  readonly fits: boolean;
}

/** why: ADR 0148 §5: two platforms on one disk share its space, so the versions of both are added up, each once. */
export function useOfDisks(
  offers: Offers,
  versions: readonly Version[],
): ReadonlyMap<string, DiskUse> {
  const needs = new Map<string, Need>();
  for (const version of versions) {
    const need = needOf(offers, version);
    if (need === undefined) continue;
    const key = `${need.platform} ${need.version}`;
    // why: `26` and `26.4` can be one version, and the first can be counted with a larger size.
    if ((needs.get(key)?.bytes ?? 0) <= need.bytes) needs.set(key, need);
  }
  const uses = new Map<string, DiskUse>();
  // why: each platform looked at the disk by itself, a moment apart, and the lower figure is the safe one.
  const disks = offers.flatMap(({ disk }) => (disk === undefined ? [] : [disk]));
  for (const { id } of disks) {
    const same = disks.filter((disk) => disk.id === id);
    const here = [...needs.values()].filter(({ disk }) => disk.id === id);
    const sumOf = (platform: Platform): number =>
      here.filter((need) => need.platform === platform).reduce((sum, { bytes }) => sum + bytes, 0);
    const bytes = { ios: sumOf("ios"), android: sumOf("android") };
    const total = bytes.ios + bytes.android;
    const freeBytes = Math.min(...same.map((disk) => disk.freeBytes));
    const keepFreeBytes = Math.max(...same.map((disk) => disk.keepFreeBytes));
    uses.set(id, {
      bytes,
      total,
      estimated: here.some(({ estimated }) => estimated),
      freeBytes,
      keepFreeBytes,
      fits: total === 0 || freeBytes - total >= keepFreeBytes,
    });
  }
  return uses;
}

export type Installed = Version &
  (
    | { readonly outcome: "installed" | "already-installed"; readonly exact: string }
    | { readonly outcome: "failed"; readonly reason: string }
    /** why: setup was stopped. The worker has the request and goes on with it, unless it then finds a reason to refuse it. `not-started` is one that still waited for its turn here. */
    | { readonly outcome: "going-on" | "not-started" }
  );

export interface InstallProgress {
  readonly stage: "waiting" | "downloading";
  readonly fraction?: number | undefined;
}

export interface InstallWatcher {
  readonly onProgress: (version: Version, progress: InstallProgress) => void;
  readonly onEnd?: (installed: Installed) => void;
}

async function installOne(
  client: SimlockAdminClient,
  version: Version,
  stopped: AbortSignal,
  { onProgress }: InstallWatcher,
): Promise<Installed> {
  if (stopped.aborted) return { ...version, outcome: "not-started" };
  try {
    const { outcome, version: exact } = await client.installComponent(version, {
      onProgress: (progress) => {
        if (!stopped.aborted) onProgress(version, progress);
      },
    });
    return { ...version, outcome, exact };
  } catch (error: unknown) {
    // why: the worker has the request, and looks for the version and its size before it tells of any progress.
    if (stopped.aborted) return { ...version, outcome: "going-on" };
    return { ...version, outcome: "failed", reason: errorMessage(error) };
  }
}

/**
 * why: the platforms side by side, and the versions of one after each other: the worker downloads one
 * of a platform at a time, and an install that waits there spends its own time limit.
 */
export async function installVersions(
  context: CommandContext,
  versions: readonly Version[],
  stopped: AbortSignal,
  watcher: InstallWatcher,
): Promise<readonly Installed[]> {
  let client: SimlockAdminClient;
  try {
    client = await connectDaemonClient(context.environment, context.token, { signal: stopped });
  } catch (error: unknown) {
    if (stopped.aborted) {
      return versions.map((version) => ({ ...version, outcome: "not-started" }));
    }
    const reason = errorMessage(error);
    return versions.map((version) => ({ ...version, outcome: "failed", reason }));
  }
  const letGo = (): void => void client.close().catch(() => undefined);
  stopped.addEventListener("abort", letGo, { once: true });
  const done = new Map<Version, Installed>();
  const inTurn = async (platform: Platform): Promise<void> => {
    for (const version of versions.filter((one) => one.platform === platform)) {
      const installed = await installOne(client, version, stopped, watcher);
      done.set(version, installed);
      watcher.onEnd?.(installed);
    }
  };
  try {
    await Promise.all([inTurn("ios"), inTurn("android")]);
  } finally {
    stopped.removeEventListener("abort", letGo);
    await client.close().catch(() => undefined);
  }
  return versions.flatMap((version) => done.get(version) ?? []);
}

/**
 * why: a signal, or a terminal that closed, ends only the wait, so setup can still say what the worker
 * may go on with. `asked` is a Ctrl-C the wizard read as a key.
 */
export async function untilStopped<T>(
  { environment: { signals, stderr, stdout } }: CommandContext,
  work: (stopped: AbortSignal) => Promise<T>,
  asked?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  // why: after a SIGHUP the terminal is gone, and a line that cannot be written must not end the command.
  for (const output of [stdout, stderr]) output.on?.("error", () => undefined);
  asked?.addEventListener("abort", stop, { once: true });
  for (const signal of HELD_SIGNALS) signals.on(signal, stop);
  try {
    return await work(controller.signal);
  } finally {
    // why: the terminal sends an ending signal to this process once more, and it may come while the last lines are written.
    if (!controller.signal.aborted) for (const signal of HELD_SIGNALS) signals.off(signal, stop);
  }
}

/** why: the status names an install only while it runs, so the list tells how it ended. */
export function howToFollow(context: CommandContext): string {
  return `To follow it: ${followUp(context, "status")}. To see whether it is there: ${followUp(context, "component list")}`;
}

/** why: what one version that was not installed says, in the report and on the screen: why, and what to run. */
export function whyNot(context: CommandContext, installed: Installed): string {
  const command = installByHand(context, installed);
  switch (installed.outcome) {
    case "failed":
      return `${withStop(installed.reason)} To try again: ${command}`;
    case "going-on":
      return `Setup was stopped, and the worker may go on with it. ${howToFollow(context)}`;
    case "not-started":
      return `Setup was stopped before it began. To install it: ${command}`;
    default:
      return "";
  }
}
