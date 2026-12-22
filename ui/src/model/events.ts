export interface ConsoleEvent {
  // why: names the event for good: survives a daemon restart.
  readonly id: string;
  readonly seq: number;
  readonly timestamp: number;
  readonly event: string;
  readonly payload: unknown;
}

export const MAX_EVENTS = 10_000;

// why: the size of one page of older events the console asks for.
export const OLDER_PAGE = 100;

// why: the same window as `simlock events --since 1h`, so the two show the same events.
export const RECENT = "1h";

// why: an envelope without a numeric `seq`, a date `timestamp`, and a string `event` and `id`
// cannot be placed in time or told apart from another, so it is dropped.
export function readEvent(data: unknown): ConsoleEvent | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { event, id, payload, seq, timestamp } = data as Record<string, unknown>;
  if (
    typeof seq !== "number" ||
    typeof timestamp !== "number" ||
    typeof event !== "string" ||
    typeof id !== "string"
  ) {
    return undefined;
  }
  if (Number.isNaN(new Date(timestamp).getTime())) return undefined;
  return { event, id, payload, seq, timestamp };
}

// why: throws when the answer has no `events` list, so the view says it could not read it rather
// than showing nothing.
export function readReplay(body: unknown): readonly ConsoleEvent[] {
  const events = (body as { readonly events?: unknown } | null)?.events;
  if (!Array.isArray(events)) throw new SyntaxError("The answer has no events list");
  return events.flatMap((data: unknown) => readEvent(data) ?? []);
}

export interface OlderPage {
  readonly events: readonly ConsoleEvent[];
  // why: counted on the raw reply, before malformed events are dropped, so a page that was full on
  // the wire is not taken for the history's end.
  readonly full: boolean;
}

export function readOlder(body: unknown): OlderPage {
  const events = readReplay(body);
  const raw = (body as { readonly events: readonly unknown[] }).events.length;
  return { events, full: raw >= OLDER_PAGE };
}

// why: where the older events stand: more may come, the history has started, the daemon no longer
// keeps older events, or the last ask failed and may be repeated.
export type HistoryState = "more" | "start" | "gone" | "failed";

export interface HistoryEnd {
  readonly text: string;
  readonly retry: boolean;
}

function localMinute(timestamp: number): string {
  const date = new Date(timestamp);
  const part = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}`;
}

// why: the last row says why the list stops; nothing is said while more may still load.
export function historyEnd(
  state: HistoryState,
  held: readonly ConsoleEvent[],
  none = "No events yet.",
): HistoryEnd | undefined {
  if (held.length >= MAX_EVENTS) {
    return {
      retry: false,
      text: `Showing the newest ${MAX_EVENTS.toLocaleString("en-US")} events.`,
    };
  }
  const oldest = held.at(-1);
  if (state === "start") {
    return {
      retry: false,
      text: oldest === undefined ? none : `Start of the history (${localMinute(oldest.timestamp)})`,
    };
  }
  if (state === "gone") return { retry: false, text: "Older events are no longer kept." };
  if (state === "failed") {
    return { retry: true, text: "Older events are not available right now." };
  }
  return undefined;
}

// why: identity is the `id` alone, so an event seen twice, by the stream and by the `since` window,
// is shown once.
function keyOf(event: ConsoleEvent): string {
  return event.id;
}

// why: `seq` orders events inside the same millisecond.
function newestFirst(a: ConsoleEvent, b: ConsoleEvent): number {
  return b.timestamp - a.timestamp || b.seq - a.seq;
}

export function mergeEvents(
  current: readonly ConsoleEvent[],
  incoming: readonly ConsoleEvent[],
): readonly ConsoleEvent[] {
  const seen = new Set(current.map(keyOf));
  const added: ConsoleEvent[] = [];
  for (const event of incoming) {
    const key = keyOf(event);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(event);
  }
  if (added.length === 0) return current;
  return [...current, ...added].sort(newestFirst).slice(0, MAX_EVENTS);
}

// why: rounded up, so the gap's first event is inside the window.
export function sinceFor(ms: number): string {
  return `${Math.ceil(ms / 1_000)}s`;
}

const SUBJECTS = ["lease", "device", "worker", "component"] as const;

export type Subject = (typeof SUBJECTS)[number] | "other";

export function subjectOf(name: string): Subject {
  const subject = name.split(".", 1)[0];
  return SUBJECTS.find((known) => known === subject) ?? "other";
}

// why: `worker.rejected` has no worker: its `workerId` is what a refused dial claimed, so it names
// no worker and shows only in the payload.
export function workerIdOf(event: ConsoleEvent): string | undefined {
  const { payload } = event;
  if (event.event === "worker.rejected" || typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const workerId = (payload as Record<string, unknown>).workerId;
  return typeof workerId === "string" ? workerId : undefined;
}

// why: on a gateway an event names the worker it happened on; a single host's names none, since every
// event is the host's own. So one that names no worker, or this one, is this worker's.
export function isOfWorker(event: ConsoleEvent, workerId: string): boolean {
  const named = workerIdOf(event);
  return named === undefined || named === workerId;
}

// why: the worker an event belongs to for display, filtering and links. A relayed event names it in
// `workerId`; a gateway's own `lease.rejected` (reason `worker-failed`) names it in `worker`, never
// `workerId`, which marks a relayed event (ADR 0014 §6). `request.granted` stays as it was, and a
// relayed lease id is still matched through `workerIdOf` alone.
export function eventWorkerId(event: ConsoleEvent): string | undefined {
  return (
    workerIdOf(event) ??
    (event.event === "lease.rejected" ? textField(event.payload, "worker") : undefined)
  );
}

// why: a payload that is not an object shows as one pair, `payload`, so an unknown shape is still
// shown whole.
export function payloadPairs(
  payload: unknown,
): readonly { readonly key: string; readonly value: string }[] {
  if (payload === undefined) return [];
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return [{ key: "payload", value: valueText(payload) }];
  }
  return Object.entries(payload).map(([key, value]) => ({ key, value: valueText(value) }));
}

function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

export function timeOfDay(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

// why: the minute a lease was granted or a device got ready: a tile has no room for seconds.
export function clockTime(timestamp: number): string {
  return timeOfDay(timestamp).slice(0, 5);
}

export function textField(payload: unknown, key: string): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

// why: on a gateway an event belongs to a worker when its payload names it (a relayed event, or the
// gateway's own `worker.*`); a single host's events carry no worker id, since every one is the
// host's own, so all of them are the one worker's. Until the mode is known the gateway rule holds,
// which never shows an event that is not the worker's.
export function eventsOfWorker(
  events: readonly ConsoleEvent[],
  workerId: string,
  mode: "gateway" | "worker" | undefined,
): readonly ConsoleEvent[] {
  return events
    .filter((event) => mode === "worker" || eventWorkerId(event) === workerId)
    .toSorted((a, b) => b.timestamp - a.timestamp || b.seq - a.seq);
}
