import { platformName } from "../../../src/contract/inbox/index";

import { shortHolder } from "./holder";
import { streamPath } from "./paths";
import { SCREEN_CAPTURE_LIMIT, streamOffer, streamsDevice, type StreamOffer } from "./screen";
import { formatDuration } from "./time";
import { deviceStateStatus, type Toned } from "./tones";
import { type WorkerView, workerName } from "./workers";

export interface ScreenTile {
  readonly key: string;
  readonly workerId: string;
  readonly deviceId: string;
  readonly worker: string;
  readonly label: string;
  readonly platform: string;
  readonly runtime: string;
  readonly state: Toned;
  readonly offer: StreamOffer;
  readonly to: `/${string}`;
  readonly holder?: { readonly short: string; readonly full: string };
  readonly leasedFor?: string;
}

export type ScreenFilter = "leased" | "ready" | "all";

export const SCREEN_FILTERS: readonly { readonly value: ScreenFilter; readonly label: string }[] = [
  { label: "Leased", value: "leased" },
  { label: "Ready", value: "ready" },
  { label: "All", value: "all" },
];

// why: what an operator watches is an agent's work, so leased devices come first, by holder.
// `tilesOf` makes a tile of every device a worker lists, because a watched tile outlives the
// device's running; `screensOf` is the running ones, which are the page's table.
export function screensOf(workers: readonly WorkerView[], now: number): ScreenTile[] {
  return tilesOf(workers, now).filter((tile) => streamsDevice(tile.state.word, { offered: true }));
}

export function tilesOf(workers: readonly WorkerView[], now: number): ScreenTile[] {
  return workers
    .flatMap((worker) => {
      const leases = new Map((worker.leases ?? []).map((lease) => [lease.deviceId, lease]));
      return (worker.devices ?? []).map((device): ScreenTile => {
        const lease = device.state === "leased" ? leases.get(device.id) : undefined;
        return {
          key: JSON.stringify([worker.id, device.id]),
          workerId: worker.id,
          deviceId: device.id,
          worker: workerName(worker),
          label: device.spec.model,
          platform: platformName(device.spec.platform),
          runtime: device.spec.osVersion,
          state: deviceStateStatus(device.state),
          offer:
            worker.connection === "connected"
              ? streamOffer(worker)
              : {
                  offered: false,
                  reason: `${workerName(worker)} is ${worker.connection}.`,
                },
          to: streamPath(worker.id, device.id),
          ...(lease === undefined
            ? {}
            : {
                holder: { full: lease.requesterId, short: shortHolder(lease.requesterId) },
                leasedFor: formatDuration(now - lease.grantedAt),
              }),
        };
      });
    })
    .sort(byLeaseThenHolder);
}

function byLeaseThenHolder(a: ScreenTile, b: ScreenTile): number {
  const rank = (tile: ScreenTile) => (tile.state.word === "leased" ? 0 : 1);
  return (
    rank(a) - rank(b) ||
    compare(a.holder?.full ?? "", b.holder?.full ?? "") ||
    compare(a.key, b.key)
  );
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function filterScreens(tiles: readonly ScreenTile[], filter: ScreenFilter): ScreenTile[] {
  return filter === "all" ? [...tiles] : tiles.filter((tile) => tile.state.word === filter);
}

// why: the watched devices live in the address, so a reload or Back from a device's page keeps
// them. A key that never named a device is dropped, and never more than the budget.
const WATCH = "watch";

export function readWatch(search: string): string[] {
  return [...new Set(new URLSearchParams(search).getAll(WATCH))];
}

export function writeWatch(search: string, keys: readonly string[]): string {
  const params = new URLSearchParams(search);
  params.delete(WATCH);
  for (const key of keys.slice(0, SCREEN_CAPTURE_LIMIT)) params.append(WATCH, key);
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

// why: a watched tile stays until Stop watching (the decision on #2547), so its lease's end and then
// its device's going have a place to say why. A device the worker no longer lists is answered by the
// tile it last had, `gone` and no longer held; a key that never had a tile is dropped.
export function watchedOf(
  tiles: readonly ScreenTile[],
  keys: readonly string[],
  kept: ReadonlyMap<string, ScreenTile> = new Map(),
): ScreenTile[] {
  const byKey = new Map(tiles.map((tile) => [tile.key, tile]));
  return keys
    .flatMap((key) => {
      const tile = byKey.get(key);
      const last = kept.get(key);
      return tile ?? (last === undefined ? [] : [goneOf(last)]);
    })
    .slice(0, SCREEN_CAPTURE_LIMIT);
}

// why: a gone device has nothing to stream whatever its worker offered, so the offer the tile last
// had (a worker that had dropped off) is not carried over: it would put its notice where the reason
// the lease ended goes. `streamsDevice` keeps capture off for `gone` regardless of the offer.
function goneOf(tile: ScreenTile): ScreenTile {
  const { holder: _holder, leasedFor: _leasedFor, ...rest } = tile;
  return { ...rest, offer: { offered: true }, state: deviceStateStatus("gone") };
}

export function screenNotice(input: {
  readonly connected: boolean;
  readonly offer: StreamOffer;
  readonly active: boolean;
}): string | undefined {
  if (!input.connected) return "Disconnected from the daemon.";
  if (!input.offer.offered) return input.offer.reason ?? "Streaming is unavailable.";
  return input.active ? undefined : "Paused while this tab is hidden.";
}

export type AcquireCapture = (signal: AbortSignal) => Promise<(() => void) | undefined>;

// why: the page leaves room for data reads beside its event stream on HTTP/1. Aborting an owner
// removes its picture, but only completion of its reader's cleanup gives its place to another tile.
export function createCaptureBudget(): AcquireCapture {
  let owners = 0;
  const waiting = new Set<() => void>();
  return (signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      const cancel = () => {
        waiting.delete(admit);
        signal.removeEventListener("abort", cancel);
        resolve(undefined);
      };
      const admit = () => {
        if (owners >= SCREEN_CAPTURE_LIMIT) return;
        waiting.delete(admit);
        signal.removeEventListener("abort", cancel);
        owners++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          owners--;
          for (const next of waiting) next();
        });
      };
      waiting.add(admit);
      signal.addEventListener("abort", cancel, { once: true });
      admit();
    });
}
