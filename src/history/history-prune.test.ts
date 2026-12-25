import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { type EventEnvelope } from "../bus/index.js";
import { plainProjection, ProbeSqliteOpener } from "./testing.js";
import {
  INSERTS_EVENT,
  NOW,
  directories,
  rig,
  stopping,
  relayed,
  levelRecords,
  settle,
  sizeOf,
} from "./test-history.js";
import { HOUR } from "./testing.js";

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

// why: fake time in which an hourly prune, its pauses included, is long over.
const PRUNE_TIME = 2_000;

const storedSize = (envelope: EventEnvelope): number =>
  Buffer.byteLength(JSON.stringify(envelope), "utf8");

async function fullHistory(options: {
  readonly keepEvents?: number;
  readonly retention?: number;
  readonly sqlite?: ProbeSqliteOpener;
}) {
  const sqlite = options.sqlite ?? new ProbeSqliteOpener();
  const rigged = await rig({ capacity: 10 });
  const padding = "é".repeat(1_000);
  let count = 0;
  const emit = () => stopping(rigged.bus, `${padding}${String((count += 1)).padStart(5, "0")}`);
  const first = emit();
  // why: a later event's `seq` has up to three digits more than the first one's.
  const maxBytes = (storedSize(first) + 3) * (options.keepEvents ?? 1_000_000);
  const history = rigged.history({
    maxBytes,
    sqlite,
    ...(options.retention === undefined ? {} : { retention: options.retention }),
  });
  await history.start();
  const emitted = [first];
  while (emitted.length < 2_500) {
    rigged.clock.advance(1);
    emitted.push(emit());
  }
  const figure = (sql: string): number =>
    Number(Object.values(sqlite.connections.at(-1)?.database.prepare(sql).get() ?? {})[0]);
  return {
    emit,
    emitted,
    history,
    maxBytes,
    rigged,
    // why: moves the clock one ms at a time, so at most one timer runs between two readings.
    pruneByTurns: (afterRemoval: () => void) => {
      const read = () => ({
        events: figure("SELECT count(*) FROM events"),
        pages: figure("PRAGMA page_count"),
      });
      const most = { events: 0, pages: 0 };
      rigged.clock.advance(NOW + HOUR - 1 - rigged.clock.now());
      let last = read();
      while (rigged.clock.now() < NOW + HOUR + PRUNE_TIME) {
        rigged.clock.advance(1);
        const now = read();
        most.events = Math.max(most.events, last.events - now.events);
        most.pages = Math.max(most.pages, last.pages - now.pages);
        if (now.events < last.events || now.pages < last.pages) afterRemoval();
        last = read();
      }
      return most;
    },
  };
}

describe("createEventHistory", () => {
  it("the hourly prune of a history over maxBytes removes at most 100 events and about 200 pages in one turn of the event loop, keeps every event written between two turns, and counts them, so it ends within one step of maxBytes and the next hour removes nothing", async () => {
    const full = await fullHistory({ keepEvents: 1_200 });
    const during: EventEnvelope[] = [];

    const most = full.pruneByTurns(() => during.push(full.emit()));
    const kept = await full.history.replay({ sinceTs: 0 });
    full.rigged.clock.advance(HOUR + PRUNE_TIME);
    const keptAfterSecondHour = await full.history.replay({ sinceTs: 0 });
    await full.history.stop();

    expect(most.events).toBe(100);
    // why: SQLite frees a page of its own bookkeeping on top of the 200 asked for.
    expect(most.pages).toBeGreaterThan(0);
    expect(most.pages).toBeLessThanOrEqual(202);
    expect(during.length).toBeGreaterThan(13);
    expect(kept).toEqual([...full.emitted, ...during].slice(-kept.length));
    expect(kept.slice(-during.length)).toEqual(during);
    const bytes = kept.reduce((sum, envelope) => sum + storedSize(envelope), 0);
    const step = kept.slice(0, 100).reduce((sum, envelope) => sum + storedSize(envelope), 0);
    expect(bytes).toBeLessThanOrEqual(full.maxBytes);
    // why: events written after the last delete step only add to the size
    expect(bytes).toBeGreaterThan(full.maxBytes - step);
    expect(keptAfterSecondHour).toEqual(kept);
  });

  it("the hourly prune removes at most 100 events older than retention in one turn of the event loop, and all of them in the end", async () => {
    const full = await fullHistory({ retention: HOUR - 1_250 });

    const most = full.pruneByTurns(() => undefined);
    const kept = await full.history.replay({ sinceTs: 0 });
    await full.history.stop();

    expect(most.events).toBe(100);
    expect(kept).toEqual(full.emitted.slice(1_250));
  });

  it("stop() between two steps of the hourly prune ends it with no timer, warning or error, and the next start prunes the rest", async () => {
    const full = await fullHistory({ keepEvents: 1_200 });
    full.rigged.clock.advance(NOW + HOUR + 20 - full.rigged.clock.now());

    const midway = (await full.history.replay({ sinceTs: 0 })).length;
    await full.history.stop();
    const timers = full.rigged.clock.pendingTimerCount;
    full.rigged.clock.advance(PRUNE_TIME);
    const next = full.rigged.history({ maxBytes: full.maxBytes });
    await next.start();
    const kept = await next.replay({ sinceTs: 0 });
    await next.stop();

    expect(midway).toBe(2_300);
    expect(timers).toBe(0);
    expect(levelRecords(full.rigged, "warn") + levelRecords(full.rigged, "error")).toBe(0);
    // why: 2 300 were left, and a start removes 1 000 at a time.
    expect(kept).toEqual(full.emitted.slice(-300));
  });

  it("a write that fails between two steps of the hourly prune does not stop the prune, and a step that fails leaves the size true, so the next hour prunes to maxBytes", async () => {
    let failing: RegExp | undefined;
    const sqlite = new ProbeSqliteOpener({
      fault: (call) => {
        if (call.kind === "prepare" && failing?.test(call.sql)) throw new Error("disk failed");
      },
    });
    const full = await fullHistory({ keepEvents: 1_200, sqlite });
    const count = () =>
      Number(sqlite.connections[0]?.database.prepare("SELECT count(*) AS n FROM events").get()?.n);
    full.rigged.clock.advance(NOW + HOUR + 20 - full.rigged.clock.now());
    failing = /DELETE FROM events/;
    full.rigged.clock.advance(15);
    const afterFailedStep = count();
    const warnings = levelRecords(full.rigged, "warn");
    failing = undefined;
    full.rigged.clock.advance(HOUR);
    const secondPrune = count();
    failing = INSERTS_EVENT;
    full.emit();
    const { writing } = full.history.status();
    failing = undefined;
    full.rigged.clock.advance(PRUNE_TIME);
    const settled = count();
    await full.history.stop();

    expect(afterFailedStep).toBe(2_300);
    expect(warnings).toBe(1);
    expect(secondPrune).toBeLessThan(afterFailedStep);
    expect(secondPrune).toBeGreaterThan(1_200);
    expect(writing).toBe(false);
    expect(settled).toBe(1_200);
    expect(levelRecords(full.rigged, "warn")).toBe(1);
  });

  it("prune deletes event rows older than retention and keeps one stamped exactly at the cutoff", async () => {
    const rigged = await rig();
    const retention = 2 * HOUR;
    const cutoff = NOW - retention;
    relayed(rigged.bus, "evt_old", cutoff - 1);
    const atCutoff = relayed(rigged.bus, "evt_cutoff", cutoff);
    const newer = relayed(rigged.bus, "evt_newer", cutoff + 1);
    const history = rigged.history({ retention });

    await history.start();
    const replayed = await history.replay({ sinceTs: 0 });
    await history.stop();

    expect(replayed).toEqual([atCutoff, newer]);
  });

  it("prune deletes the oldest event rows, 1 000 per step, until their stored size fits maxBytes, keeps the newest, and after the prune history.db plus its -wal is smaller than before it and the -wal is empty", async () => {
    const rigged = await rig({ capacity: 10 });
    const writer = rigged.history();
    await writer.start();
    const padding = "é".repeat(1_000);
    const emitted: EventEnvelope[] = [];
    for (let index = 0; index < 2_500; index += 1) {
      rigged.clock.advance(1);
      emitted.push(stopping(rigged.bus, `${padding}${index}`));
    }
    await writer.stop();
    const newest1200 = emitted
      .slice(-1_200)
      .reduce((sum, envelope) => sum + storedSize(envelope), 0);
    const diskSize = async (): Promise<number> =>
      (await sizeOf(rigged.dbPath)) + (await sizeOf(`${rigged.dbPath}-wal`));
    const before = await diskSize();
    const next = await rig({ directory: rigged.directory });
    const history = next.history({ maxBytes: newest1200 });

    await history.start();
    const kept = await history.replay({ sinceTs: 0 });
    // why: read while the file is open; closing it would drop the -wal and hide a missing checkpoint
    const after = await diskSize();
    const walAfter = await sizeOf(`${rigged.dbPath}-wal`);
    await history.stop();

    expect(kept).toEqual(emitted.slice(-500));
    expect(after).toBeLessThan(before);
    expect(walAfter).toBe(0);
  });

  it("the hourly prune counts the size of events written since start(), so it trims the oldest 100 at a time to maxBytes and the next hour trims nothing more", async () => {
    const rigged = await rig({ capacity: 10 });
    const probe = stopping(rigged.bus, "0000");
    const history = rigged.history({ maxBytes: storedSize(probe) * 1_200 });
    await history.start();
    const emitted: EventEnvelope[] = [probe];
    for (let index = 0; index < 2_500; index += 1) {
      rigged.clock.advance(1);
      emitted.push(stopping(rigged.bus, String(index).padStart(4, "0")));
    }

    rigged.clock.advance(HOUR + PRUNE_TIME);
    await settle();
    const kept = await history.replay({ sinceTs: 0 });
    rigged.clock.advance(HOUR);
    await settle();
    const keptAfterSecondHour = await history.replay({ sinceTs: 0 });
    await history.stop();

    expect(kept).toEqual(emitted.slice(-1_101));
    expect(keptAfterSecondHour).toEqual(emitted.slice(-1_101));
  });

  it("prune runs again one hour after start() on the clock, not before, and stop() cancels it", async () => {
    const rigged = await rig();
    const history = rigged.history({ retention: HOUR / 2 });
    await history.start();
    const old = stopping(rigged.bus, "old");

    rigged.clock.advance(HOUR - 1);
    await settle();
    expect(await history.replay({ sinceTs: 0 })).toEqual([old]);
    rigged.clock.advance(1);
    await settle();
    expect(await history.replay({ sinceTs: 0 })).toEqual([]);

    const second = stopping(rigged.bus, "second");
    rigged.clock.advance(HOUR - 1);
    await settle();
    expect(await history.replay({ sinceTs: 0 })).toEqual([second]);
    rigged.clock.advance(1);
    await settle();
    expect(await history.replay({ sinceTs: 0 })).toEqual([]);

    await history.stop();
    expect(rigged.clock.pendingTimerCount).toBe(0);
  });

  it("a prune step that throws logs one warning, writing goes on, and the next prune tries again", async () => {
    const rigged = await rig();
    let attempts = 0;
    const definition = plainProjection("failing-prune", () => ({
      apply: () => undefined,
      prune: () => {
        attempts += 1;
        throw new Error("prune failed");
      },
    }));
    const history = rigged.history({ projections: [definition] });
    await history.start();
    const attemptsAtStart = attempts;
    const warningsAtStart = levelRecords(rigged, "warn");

    rigged.clock.advance(HOUR);
    await settle();
    const afterFirst = attempts - attemptsAtStart;
    const warnings = levelRecords(rigged, "warn") - warningsAtStart;
    const later = stopping(rigged.bus, "later");
    rigged.clock.advance(HOUR);
    await settle();

    expect(afterFirst).toBe(1);
    expect(warnings).toBe(1);
    expect(attempts - attemptsAtStart).toBe(2);
    expect(history.status().writing).toBe(true);
    expect((await history.replay({ sinceTs: 0 })).at(-1)).toEqual(later);
    await history.stop();
  });

  it("a prune that fails after its age delete committed leaves the stored size true, so the next prune keeps rows under maxBytes", async () => {
    const rigged = await rig();
    const retention = 2 * HOUR;
    const old = [1, 2, 3].map((index) =>
      relayed(rigged.bus, `evt_old${index}`, NOW - 3 * HOUR + index),
    );
    const size = Buffer.byteLength(JSON.stringify(old[0]), "utf8");
    let attempts = 0;
    const definition = plainProjection("fails-once", () => ({
      apply: () => undefined,
      prune: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("prune failed");
        return false;
      },
    }));
    const history = rigged.history({ maxBytes: size * 4, projections: [definition], retention });
    await history.start();
    const fresh = [1, 2, 3].map((index) => relayed(rigged.bus, `evt_new${index}`, NOW + index));

    rigged.clock.advance(HOUR);
    await settle();
    const kept = await history.replay({ sinceTs: 0 });
    await history.stop();

    expect(attempts).toBe(2);
    expect(kept).toEqual(fresh);
  });

  it("skips on replay a row whose id the envelope schema refuses", async () => {
    const rigged = await rig();
    const history = rigged.history();
    await history.start();
    const good = relayed(rigged.bus, "evt_good", NOW);
    relayed(rigged.bus, "not an id!", NOW + 1);
    const after = relayed(rigged.bus, "evt_after", NOW + 2);

    const replayed = await history.replay({ sinceTs: 0 });
    await history.stop();
    expect(replayed).toEqual([good, after]);
  });
});
