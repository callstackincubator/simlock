import {
  createContext,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useContext,
  useSyncExternalStore,
} from "react";

import { useQuery } from "@tanstack/react-query";

import { ApiError, type ApiPath } from "../data/api";
import { parseSessionRole, type SessionRole } from "../data/identity-check";
import { createRecentFeed, type RecentFeed } from "../data/recent-feed";
import { type DaemonFacts, type DaemonMode, type ModeStore, watchMode } from "../data/mode";
import type { SessionState } from "../data/session";
import { useApi, useSession } from "./services";
import { createQueries, type Queries, resourceOf } from "./queries";
import { browserClock, documentVisibility } from "../data/live/browser";
import {
  type Clock,
  type ConnectionState,
  LiveConnection,
  type ResourceState,
  type StreamEvent,
  type StreamOpened,
} from "../data/live/connection";

export interface Now {
  readonly browser: number;
  readonly server: number;
}

const IDENTITY_RETRY_START_MS = 250;
const IDENTITY_RETRY_MAX_MS = 5_000;

export interface SignedInIdentity {
  readonly name: string | undefined;
  readonly role: SessionRole | undefined;
  readonly canSignOut: boolean;
}

export interface Live {
  readonly connection: LiveConnection;
  readonly identity?: SignedInIdentity;
  readonly mode: ModeStore;
  readonly queries: Queries;
  // why: the last hour of events, read once for every drawer of the tab that shows them.
  readonly recent: RecentFeed;
  readonly ticker: Ticker;
}

// why: exported so a screen test can stand in a fixed daemon mode without a connection.
export const LiveContext = createContext<Live | undefined>(undefined);

export function LiveProvider({ children }: { readonly children: ReactNode }) {
  const api = useApi();
  const session = useSession();
  const state = useSyncExternalStore(session.subscribe, session.state, session.state);
  const [tokenIdentity, setTokenIdentity] = useState<
    | {
        readonly session: SessionState;
        readonly name: string;
        readonly role: SessionRole | undefined;
      }
    | undefined
  >(undefined);
  const [live, setLive] = useState<Omit<Live, "identity"> | undefined>(undefined);
  useEffect(() => {
    const connection = new LiveConnection({
      api,
      clock: browserClock,
      visibility: documentVisibility,
      whenLost: session.lost,
    });
    let active = true;
    let readingIdentity = false;
    let roleKnown = false;
    let retryIdentity = false;
    let identityRetryDelay = IDENTITY_RETRY_START_MS;
    let identityTimer: unknown;
    const retryRefusedIdentity = (error: unknown) => {
      // why: a transient HTTP refusal leaves the event stream open, so it may never reopen to
      // trigger an identity read. Network failures already go through connection recovery.
      if (!active || !(error instanceof ApiError) || error.status < 500) return;
      identityTimer = browserClock.setTimeout(() => void readIdentity(), identityRetryDelay);
      identityRetryDelay = Math.min(identityRetryDelay * 2, IDENTITY_RETRY_MAX_MS);
    };
    const readIdentity = async () => {
      if (!active || state.kind !== "token" || roleKnown || session.state() !== state) return;
      browserClock.clearTimeout(identityTimer);
      readingIdentity = true;
      retryIdentity = false;
      try {
        const answer = await connection.read<{ readonly name: string; readonly role?: unknown }>(
          "/v1/identity",
          { tag: undefined },
        );
        if (!active || answer.notModified) return;
        const role = parseSessionRole(answer.body.role);
        roleKnown = role !== undefined;
        setTokenIdentity({ session: state, name: answer.body.name, role });
      } catch (error) {
        retryRefusedIdentity(error);
      } finally {
        readingIdentity = false;
        if (retryIdentity) void readIdentity();
      }
    };
    const stopIdentity = connection.onStreamOpened(() => {
      // why: a recovered stream may open before the pending identity read reports a refusal.
      if (readingIdentity) retryIdentity = true;
      else void readIdentity();
    });
    void readIdentity();
    const ticker = createTicker(browserClock, () => connection.serverNow());
    const mode = watchMode({ api, clock: browserClock, connection });
    const queries = createQueries({
      clock: browserClock,
      connection,
      visibility: documentVisibility,
    });
    const recent = createRecentFeed({
      clock: browserClock,
      connection,
      get: (path) => api.getJson(path),
    });
    setLive({ connection, mode, queries, recent, ticker });
    return () => {
      active = false;
      browserClock.clearTimeout(identityTimer);
      stopIdentity();
      queries.dispose();
      mode.dispose();
      ticker.dispose();
      connection.dispose();
    };
  }, [api, session, state]);
  const currentTokenIdentity = tokenIdentity?.session === state ? tokenIdentity : undefined;
  const identity = useMemo<SignedInIdentity>(
    () =>
      state.kind === "proxy"
        ? { canSignOut: state.signOutUrl !== undefined, name: state.name, role: state.role }
        : { canSignOut: true, name: currentTokenIdentity?.name, role: currentTokenIdentity?.role },
    [state, currentTokenIdentity],
  );
  const value = useMemo<Live | undefined>(
    () => (live === undefined ? undefined : { ...live, identity }),
    [identity, live],
  );
  if (value === undefined) return null;
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

function useLive(): Live {
  const live = useContext(LiveContext);
  if (live === undefined) throw new Error("Live data used outside LiveProvider");
  return live;
}

export function useSignedInIdentity(): SignedInIdentity {
  return useLive().identity ?? { canSignOut: true, name: undefined, role: undefined };
}

// why: fail closed before `/v1/identity` answers, and hide write controls for read-only viewers.
export function useCanAct(): boolean {
  return useLive().identity?.role === "admin";
}

export function useRouteQuery<T>(path: ApiPath, enabled = true): ResourceState<T> {
  const { queries } = useLive();
  return resourceOf(useQuery({ ...queries.options<T>(path), enabled }, queries.client));
}

// why: a write's answer that is the route's new state replaces what the page holds, so the page
// shows it at once; the next read of the route is the daemon's again.
// why: used by the action runner, which also runs where no page reads a route, so outside the live
// data it writes nothing.
export function useRouteWriter(): (path: ApiPath, data: unknown) => void {
  const queries = useContext(LiveContext)?.queries;
  return useCallback(
    (path, data) => {
      queries?.write(path, data);
    },
    [queries],
  );
}

// why: `undefined` until a read of `GET /v1/status` has said which kind of daemon this is.
export function useDaemonMode(): DaemonMode | undefined {
  const { mode } = useLive();
  return useSyncExternalStore(mode.subscribe, mode.mode, mode.mode);
}

// why: the version the daemon runs and the latest it knows, for the sidebar's notice.
export function useDaemonFacts(): DaemonFacts {
  const { mode } = useLive();
  return useSyncExternalStore(mode.subscribe, mode.daemon, mode.daemon);
}

export function useRecentFeed(): RecentFeed {
  return useLive().recent;
}

export function useConnection(): ConnectionState {
  const { connection } = useLive();
  return useSyncExternalStore(
    useCallback((listener: () => void) => connection.subscribe(listener), [connection]),
    useCallback(() => connection.state(), [connection]),
  );
}

export function useNow(): Now {
  const { ticker } = useLive();
  return useSyncExternalStore(ticker.subscribe, ticker.now);
}

export function useLiveEvents(listener: (event: StreamEvent) => void): void {
  const { connection } = useLive();
  useEffect(() => connection.onEvent(listener), [connection, listener]);
}

export function useStreamOpened(listener: (opened: StreamOpened) => void): void {
  const { connection } = useLive();
  useEffect(() => connection.onStreamOpened(listener), [connection, listener]);
}

interface Ticker {
  readonly subscribe: (listener: () => void) => () => void;
  readonly now: () => Now;
  readonly dispose: () => void;
}

function createTicker(clock: Clock, serverNow: () => number): Ticker {
  const listeners = new Set<() => void>();
  const read = (): Now => ({ browser: clock.now(), server: serverNow() });
  let current = read();
  let timer: unknown;
  const tick = () => {
    current = read();
    for (const listener of listeners) listener();
    timer = clock.setTimeout(tick, 1_000);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        current = read();
        timer = clock.setTimeout(tick, 1_000);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clock.clearTimeout(timer);
      };
    },
    now: () => current,
    dispose: () => {
      listeners.clear();
      clock.clearTimeout(timer);
    },
  };
}
