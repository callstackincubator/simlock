import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { documentVisibility } from "../data/live/browser";
import { TABLE_SIZES } from "../model/paging";
import { SCREEN_CAPTURE_LIMIT } from "../model/screen";
import {
  createCaptureBudget,
  filterScreens,
  readWatch,
  type ScreenFilter,
  screenNotice,
  screensOf,
  type ScreenTile,
  tilesOf,
  watchedOf,
  writeWatch,
} from "../model/screens";
import type { WorkerList } from "../model/workers";
import { useConnection, useNow, useRouteQuery } from "./live";
import { usePaging } from "./paging";
import { loadView, mapView } from "./resource";
import { setSearch, useSearch } from "./router";

export { SCREEN_FILTERS, type ScreenFilter, type ScreenTile } from "../model/screens";
export type { AcquireCapture } from "./screen";

export const WATCH_LIMIT = SCREEN_CAPTURE_LIMIT;

// why: the sidebar's link to Screens carries no list, so the tab remembers the last one and puts it
// back whenever the address on this page has none, whether the page just opened or was already
// open when the link was followed.
let remembered: readonly string[] = [];

export function useScreens() {
  const [acquire] = useState(createCaptureBudget);
  const [filter, setFilter] = useState<ScreenFilter>("leased");
  const now = useNow().server;
  const workers = loadView(useRouteQuery<WorkerList>("/v1/workers"));
  const every = mapView(workers, (data) => tilesOf(data.workers, now));
  const all = mapView(workers, (data) => screensOf(data.workers, now));
  const tiles = all.kind === "ready" ? all.data : [];
  const shown = filterScreens(tiles, filter);
  const paging = usePaging({
    sizes: TABLE_SIZES,
    total: all.kind === "ready" ? shown.length : undefined,
  });
  const search = useSearch();
  const keys = readWatch(search);
  useEffect(() => {
    const opened = readWatch(search);
    if (opened.length > 0) remembered = opened;
    else if (remembered.length > 0)
      setSearch(writeWatch(window.location.search, remembered), { replace: true });
  }, [search]);
  const watched = useWatched(every.kind === "ready" ? every.data : undefined, keys);
  const reasons = useEndReasons(keys);
  const watching = new Set(watched.map((tile) => tile.key));
  const write = (next: readonly string[]) => {
    remembered = next;
    setSearch(writeWatch(window.location.search, next), { replace: true });
  };
  const view = mapView(all, () => ({
    paging,
    rows: shown,
    watched,
  }));
  const connection = useConnection();
  return {
    acquire,
    choose: (next: ScreenFilter) => {
      setFilter(next);
      if (paging.page !== 1) paging.go(1);
    },
    connected: connection.phase === "connected",
    // why: handed to the picture so the reason its stream ended outlives the picture itself.
    endOf: (tile: ScreenTile): EndReason => reasons(tile.key),
    filter,
    full: watched.length >= WATCH_LIMIT,
    isWatched: (tile: ScreenTile) => watching.has(tile.key),
    stop: (tile: ScreenTile) => write(watched.map((t) => t.key).filter((key) => key !== tile.key)),
    view,
    watch: (tile: ScreenTile) => {
      if (watched.length < WATCH_LIMIT && !watching.has(tile.key))
        write([...watched.map((t) => t.key), tile.key]);
    },
  };
}

// why: a watched tile stays until Stop watching, so it keeps the reason its lease ended; the tile a
// device last had answers once the worker stops listing it. Written in render, as `state/streaming.ts`
// does, and pruned to the watched keys so a device watched again later never shows its old tile.
function useWatched(listed: readonly ScreenTile[] | undefined, keys: readonly string[]) {
  const kept = useRef(new Map<string, ScreenTile>());
  for (const key of kept.current.keys()) if (!keys.includes(key)) kept.current.delete(key);
  for (const tile of listed ?? []) if (keys.includes(tile.key)) kept.current.set(tile.key, tile);
  return listed === undefined ? [] : watchedOf(listed, keys, kept.current);
}

export interface EndReason {
  readonly reason: string | undefined;
  readonly set: (reason: string | undefined) => void;
}

// why: the reason a watched device's lease ended comes from its stream, and the picture that holds
// the stream goes away while the tab is hidden or the connection is lost, so it is kept here, above
// the tiles, by watched key. It is pruned to the watched keys in render, as `useWatched` does, so a
// device watched again later starts without its old reason.
function useEndReasons(keys: readonly string[]) {
  const kept = useRef(new Map<string, string>());
  const [, render] = useReducer((count: number) => count + 1, 0);
  for (const key of kept.current.keys()) if (!keys.includes(key)) kept.current.delete(key);
  return (key: string): EndReason => ({
    reason: kept.current.get(key),
    set: (reason) => {
      if (kept.current.get(key) === reason) return;
      if (reason === undefined) kept.current.delete(key);
      else kept.current.set(key, reason);
      render();
    },
  });
}

// why: a watched screen pauses while the browser tab is hidden and resumes when it is shown.
export function useScreenTile(tile: ScreenTile, connected: boolean) {
  const hidden = useSyncExternalStore(
    documentVisibility.subscribe,
    documentVisibility.hidden,
    () => true,
  );
  return { notice: screenNotice({ active: !hidden, connected, offer: tile.offer }) };
}
