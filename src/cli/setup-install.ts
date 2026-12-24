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

export type Offers = ComponentAvailableOutput["platforms"];
export type Offer = Offers[number];
export type Offered = Offer["versions"][number];

export function nameOf({ platform, version }: Version): string {
  return `${PLATFORM_NAMES[platform]} ${version === LATEST ? "newest version" : version}`;
}

export function installByHand(context: CommandContext, { platform, version }: Version): string {
  return followUp(context, `component install ${platform} ${version}`);
}

export async function readOffers(context: CommandContext, stopped?: AbortSignal): Promise<Offers> {
  const client = await connectDaemonClient(context.environment, context.token);
  const letGo = (): void => void client.close().catch(() => undefined);
  try {
    stopped?.throwIfAborted();
    stopped?.addEventListener("abort", letGo, { once: true });
    return (await client.listAvailableComponents()).platforms;
  } catch (error: unknown) {
    throw await asOtherReleaseOfWorker(context, error, SETUP_AGAIN);
  } finally {
    stopped?.removeEventListener("abort", letGo);
    await client.close();
  }
}

/** why: `latest` is the first row of a list that is newest first, and may be there under its own version. */
export function offeredAs(offer: Offer | undefined, version: string): Offered | undefined {
  return version === LATEST
    ? offer?.versions[0]
    : offer?.versions.find((row) => row.version === version);
}

interface Need {
  readonly platform: Platform;
  readonly version: string;
  readonly bytes: number;
  readonly estimated: boolean;
  readonly disk: NonNullable<Offer["disk"]>;
}

/** why: `undefined` for a version nobody knows the size of, which the worker counts by itself when it starts. */
function needOf(offers: Offers, { platform, version }: Version): Need | undefined {
  const offer = offers.find((entry) => entry.platform === platform);
  if (offer?.disk === undefined) return undefined;
  const { disk, unavailable } = offer;
  const row = offeredAs(offer, version);
  if (row === undefined) {
    const bytes = unavailable?.installBytes;
    return bytes === undefined ? undefined : { platform, version, bytes, estimated: true, disk };
  }
  const { installBytes: bytes, estimated } = row;
  if (row.installed || bytes === undefined) return undefined;
  return { platform, version: row.version, bytes, estimated, disk };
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
    if (need !== undefined) needs.set(`${need.platform} ${need.version}`, need);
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
    /** why: setup was stopped. The worker goes on with an install that has begun, whoever asked for it. */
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
  let begun = false;
  try {
    const { outcome, version: exact } = await client.installComponent(version, {
      onProgress: (progress) => {
        begun = true;
        if (!stopped.aborted) onProgress(version, progress);
      },
    });
    return { ...version, outcome, exact };
  } catch (error: unknown) {
    if (stopped.aborted) return { ...version, outcome: begun ? "going-on" : "not-started" };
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
    client = await connectDaemonClient(context.environment, context.token);
  } catch (error: unknown) {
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
 * goes on with. `asked` is a Ctrl-C the wizard read as a key.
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

/** why: what one version that was not installed says, in the report and on the screen: why, and what to run. */
export function whyNot(context: CommandContext, installed: Installed): string {
  const command = installByHand(context, installed);
  switch (installed.outcome) {
    case "failed":
      return `${withStop(installed.reason)} To try again: ${command}`;
    case "going-on":
      return `Setup was stopped, and the worker goes on with it. To follow it: ${followUp(context, "status")}`;
    case "not-started":
      return `Setup was stopped before it began. To install it: ${command}`;
    default:
      return "";
  }
}
