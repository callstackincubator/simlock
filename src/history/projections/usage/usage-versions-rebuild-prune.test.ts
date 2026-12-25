import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { NodeSqliteOpener } from "../../../ports/storage/index.js";
import { type HistoryProjectionDefinition } from "../../index.js";
import {
  MIN,
  HOUR,
  DAY,
  T0,
  directories,
  type Rig,
  rig,
  count,
  execOn,
  rowsOf,
  factsOf,
  buckets,
  row,
  requested,
  granted,
  capacity,
  figure,
} from "./test-usage.js";
import { eventPayload } from "../../../test-support/events.js";

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("usage projection: versions", () => {
  const versioned = (
    version: number,
    migrations: readonly string[],
  ): HistoryProjectionDefinition => ({
    check: () => true,
    create: (database) => ({
      apply: (envelope) => {
        if (version === 1) {
          database.prepare("INSERT INTO kept (id) VALUES (?)").run(envelope.id);
        }
      },
      prune: () => false,
      rebuild: () => undefined,
    }),
    migrations,
    name: "kept",
    version,
  });
  const CREATE = "CREATE TABLE kept (id TEXT)";
  const ADD = "ALTER TABLE kept ADD COLUMN extra INTEGER DEFAULT 7";

  it("a stored version below the code's is migrated and keeps its rows", async () => {
    const first = await rig({ projections: [versioned(1, [CREATE])] });
    first.emit("daemon.stopping", eventPayload("daemon.stopping", { reason: "a" }));
    await first.history.stop();

    const second = await rig({
      directory: first.directory,
      projections: [versioned(2, [CREATE, ADD])],
    });
    const database = await new NodeSqliteOpener().open(second.path, { readOnly: true });
    try {
      const kept = database.prepare("SELECT id, extra FROM kept").all();
      expect(kept).toHaveLength(1);
      expect(kept[0]?.extra).toBe(7);
    } finally {
      database.close();
    }
    await second.history.stop();
  });

  it("a migration that throws, or a stored version above the code's, makes start() reject naming the projection and versions, with every row kept", async () => {
    const first = await rig({ projections: [versioned(1, [CREATE])] });
    first.emit("daemon.stopping", eventPayload("daemon.stopping", { reason: "a" }));
    await first.history.stop();

    const broken = await rig({
      directory: first.directory,
      projections: [versioned(2, [CREATE, "ALTER TABLE missing ADD COLUMN x INTEGER"])],
      start: false,
    });
    await expect(broken.history.start()).rejects.toThrow(/kept.*1.*2/s);
    await broken.history.stop();
    const accepted = await rig({
      directory: first.directory,
      projections: [versioned(3, [CREATE, ADD, ADD.replace("extra", "more")])],
    });
    accepted.emit("daemon.stopping", eventPayload("daemon.stopping", { reason: "b" }));
    await accepted.history.stop();

    const newer = await rig({
      directory: first.directory,
      projections: [versioned(2, [CREATE, ADD])],
      start: false,
    });
    await expect(newer.history.start()).rejects.toThrow(/kept.*3.*2/s);
    await newer.history.stop();

    expect(await count(first, "SELECT count(*) AS n FROM kept")).toBe(1);
  });
});

describe("usage projection: rebuild", () => {
  async function seed(r: Rig, requests: number): Promise<void> {
    for (let index = 0; index < requests; index += 1) {
      r.at(T0 + index);
      r.emit("lease.requested", requested(`R${index}`));
      if (index % 7 === 0) r.emit("lease.granted", granted(`L${index}`, `R${index}`));
    }
    r.emit(
      "device.ready",
      eventPayload("device.ready", { bootDuration: 10, deviceId: "d", platform: "ios" }),
    );
    r.emit("capacity.changed", capacity({ ios: [2, 0, 4] }));
  }
  const breakMinuteTable = (path: string) =>
    execOn(path, "ALTER TABLE minute_rows DROP COLUMN knownMs");

  it("a rebuild given rebuildBatch 10 replays 25 events in three batches of 10, 10 and 5, each in its own turn of the event loop", async () => {
    // why: each of the three tests below needs two or more batches, so each seeds about 26 events and `rebuildBatch: 10` splits the rebuild into several batches (#1911).
    let turn = 0;
    const turns: number[] = [];
    const recorded = (check: boolean): HistoryProjectionDefinition => ({
      check: () => check,
      create: () => ({
        apply: () => {
          if (!check) turns.push(turn);
        },
        prune: () => false,
        rebuild: () => undefined,
      }),
      migrations: [],
      name: "recorded",
      version: 1,
    });
    const first = await rig({ projections: [recorded(true)] });
    for (let index = 0; index < 25; index += 1)
      first.emit("lease.requested", requested(`R${index}`));
    await first.history.stop();

    const second = await rig({
      at: T0 + MIN,
      directory: first.directory,
      projections: [recorded(false)],
      rebuildBatch: 10,
      start: false,
    });
    let ticking = true;
    const tick = (): void => {
      turn += 1;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    await second.history.start();
    ticking = false;

    const batches = [...new Set(turns)].map((at) => turns.filter((other) => other === at).length);
    expect(second.history.status().rebuiltAt).toBe(T0 + MIN);
    expect(batches).toEqual([10, 10, 5]);
    await second.history.stop();
  });

  it("a failed check rebuilds in batches with other work running between them: rows older than the oldest event are kept, the rest equal the live rows, an event emitted mid-rebuild is projected once, and status() gives rebuiltAt after; a start with nothing to fix gives neither field", async () => {
    const first = await rig({ eventRetention: DAY });
    first.at(T0 - 2 * DAY);
    first.emit("lease.requested", requested("OLD"));
    first.at(T0);
    await seed(first, 21);
    const live = {
      facts: await factsOf(first),
      minutes: await buckets(first, { from: T0, platform: "ios", to: T0 + 5 * MIN }),
      requests: (await rowsOf(first)).filter((candidate) => candidate.requestId !== "OLD"),
    };
    await first.history.stop();
    await breakMinuteTable(first.path);

    const second = await rig({
      at: T0 + MIN,
      directory: first.directory,
      eventRetention: DAY,
      rebuildBatch: 10,
      start: false,
    });
    let between = 0;
    const ticker = setInterval(() => undefined, 1);
    const tick = (): void => {
      const status = second.history.status();
      if (status.opened && status.rebuiltAt === undefined) {
        between += 1;
        if (between === 1) second.emit("lease.requested", requested("MID"));
      }
      if (status.rebuiltAt === undefined) setImmediate(tick);
    };
    setImmediate(tick);
    await second.history.start();
    clearInterval(ticker);

    const requests = await rowsOf(second);
    expect(second.history.status().rebuiltAt).toBe(T0 + MIN);
    expect(between).toBeGreaterThanOrEqual(2);
    expect(requests.filter((candidate) => candidate.requestId === "MID")).toHaveLength(1);
    expect(requests.filter((candidate) => candidate.requestId === "OLD")).toHaveLength(1);
    expect(requests.filter((candidate) => !["MID", "OLD"].includes(candidate.requestId))).toEqual(
      live.requests,
    );
    expect(await factsOf(second)).toEqual(live.facts);
    const withMid = live.minutes.map((bucket) =>
      bucket.start < T0 + MIN
        ? bucket
        : {
            // why: the first run was never stopped, so the second run (MID is its first event) carries none of its other levels over the downtime.
            knownMs: bucket.knownMs,
            start: bucket.start,
            waiting: {
              integral: (bucket.waiting?.integral ?? 0) + MIN,
              peak: (bucket.waiting?.peak ?? 0) + 1,
            },
          },
    );
    expect(await buckets(second, { from: T0, platform: "ios", to: T0 + 5 * MIN })).toEqual(withMid);
    await second.history.stop();

    const third = await rig({ at: T0 + 2 * MIN, directory: first.directory, eventRetention: DAY });
    expect(third.history.status()).not.toHaveProperty("rebuiltAt");
    expect(third.history.status()).not.toHaveProperty("rebuildFailed");
    await third.history.stop();
  });

  it("a caught-up lease end keeps its own time for the held time and steps the charts at its worker's latest worker.connected time, and a rebuild gives the same rows", async () => {
    const play = async (restart: boolean) => {
      const r = await rig({ eventRetention: DAY, fleet: true });
      r.emit("lease.requested", requested("X1"));
      r.relay("w1", "capacity.changed", capacity({ global: [1, 0, 4], ios: [1, 0, 2] }), T0);
      r.relay("w1", "lease.granted", granted("WL1", "X1"), T0);
      r.emit(
        "request.granted",
        eventPayload("request.granted", {
          leaseId: "G-X1",
          requestId: "X1",
          worker: "w1",
          workerLeaseId: "WL1",
        }),
      );
      r.at(T0 + MIN);
      r.emit(
        "worker.disconnected",
        eventPayload("worker.disconnected", { leaseCount: 1, workerId: "w1" }),
      );
      if (restart) {
        r.at(T0 + 2 * MIN);
        r.emit("daemon.stopping", eventPayload("daemon.stopping", { reason: "signal" }));
        r.at(T0 + 3 * MIN);
        r.emit(
          "daemon.started",
          eventPayload("daemon.started", { configSnapshot: {}, version: "1" }),
        );
      }
      r.relay("w1", "worker.connected", {}, T0 + 5 * MIN);
      r.relay(
        "w1",
        "lease.expired",
        { deviceId: "dev-WL1", leaseId: "WL1", ownerId: "alice" },
        T0 + 2 * MIN,
      );
      r.relay(
        "w1",
        "capacity.changed",
        capacity({ global: [0, 0, 4], ios: [0, 0, 2] }),
        T0 + 6 * MIN,
      );
      return r;
    };
    const read = async (r: Rig) => ({
      held: await count(r, "SELECT count(*) AS n FROM held_leases"),
      heldMs: row(await rowsOf(r), "X1").heldMs,
      star: await buckets(r, { from: T0, platform: "ios", to: T0 + 7 * MIN, workerId: "*" }),
      worker: await buckets(r, { from: T0, platform: "ios", to: T0 + 7 * MIN, workerId: "w1" }),
    });
    const minute = (buckets: readonly { start: number }[]) =>
      buckets.map((bucket) => (bucket.start - T0) / MIN);

    for (const restart of [false, true]) {
      const live = await play(restart);
      const seen = await read(live);
      expect(seen.held).toBe(0);
      expect(seen.heldMs).toBe(2 * MIN);
      expect(minute(seen.worker)).toEqual([0, 5, 6]);
      expect(
        figure(
          seen.worker.find((b) => b.start === T0 + 5 * MIN),
          "leasesHeld",
        )?.peak,
      ).toBe(0);
      expect(
        figure(
          seen.star.find((b) => b.start === T0 + 5 * MIN),
          "leasesHeld",
        )?.peak,
      ).toBe(0);
      expect(minute(seen.star).filter((m) => m > 1 && m < 5)).toEqual(restart ? [] : [2, 3, 4]);
      await live.history.stop();
      await breakMinuteTable(live.path);

      const rebuilt = await rig({
        at: T0 + 8 * MIN,
        directory: live.directory,
        eventRetention: DAY,
        fleet: true,
      });
      expect(await read(rebuilt)).toEqual(seen);
      await rebuilt.history.stop();
    }
  });

  it("a stop mid-rebuild leaves the mark and the next start rebuilds", async () => {
    const first = await rig();
    await seed(first, 21);
    const live = await rowsOf(first);
    await first.history.stop();
    await breakMinuteTable(first.path);

    const second = await rig({
      at: T0 + MIN,
      directory: first.directory,
      rebuildBatch: 10,
      start: false,
    });
    const starting = second.history.start();
    let stoppedAtTurn = 0;
    const stopping = new Promise<void>((resolve) => {
      let turn = 0;
      const wait = (): void => {
        turn += 1;
        const status = second.history.status();
        // why: the second turn after the file opens is after batch one commits and before the last batch (each batch is one turn).
        if (status.opened && status.rebuiltAt === undefined) stoppedAtTurn += 1;
        if (stoppedAtTurn === 2) void second.history.stop().then(resolve);
        else if (turn < 1000) setImmediate(wait);
        else resolve();
      };
      setImmediate(wait);
    });
    await Promise.all([starting, stopping]);
    expect(stoppedAtTurn).toBe(2);
    expect(second.history.status()).not.toHaveProperty("rebuiltAt");

    const third = await rig({ at: T0 + 2 * MIN, directory: first.directory });
    expect(third.history.status().rebuiltAt).toBe(T0 + 2 * MIN);
    expect(await rowsOf(third)).toEqual(live);
    await third.history.stop();
  });

  it("a rebuild that throws leaves no rows for the events' window, rebuildFailed true, writing true, no rebuiltAt, one error, and later events are still written", async () => {
    const first = await rig();
    await seed(first, 21);
    await first.history.stop();
    await breakMinuteTable(first.path);
    await execOn(
      first.path,
      "CREATE TRIGGER refuse BEFORE INSERT ON request_rows WHEN NEW.requestId = 'R15' BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );

    const second = await rig({ at: T0 + MIN, directory: first.directory, rebuildBatch: 10 });
    second.emit("lease.requested", requested("LATER"));
    const status = second.history.status();
    const stored = await second.history.replay({ sinceTs: 0 });

    expect(status).toMatchObject({ rebuildFailed: true, writing: true });
    expect(status).not.toHaveProperty("rebuiltAt");
    expect(second.logs.records.filter((record) => record.level === "error")).toHaveLength(1);
    expect(await rowsOf(second)).toEqual([]);
    expect(
      stored.some(
        (envelope) =>
          envelope.payload && (envelope.payload as { requestId?: string }).requestId === "LATER",
      ),
    ).toBe(true);
    await second.history.stop();
  });
});

describe("usage projection: prune", () => {
  it("the hourly prune deletes at most 100 usage rows older than metrics.retention in one turn of the event loop, from every table and key, and keeps the rest", async () => {
    const rigged = await rig({ metricsRetention: DAY });
    const cutoff = T0 + HOUR - DAY;
    // why: 150 old rows and one at the cutoff for each table, and for each of two workers and two platforms of the minute rows.
    const numbers = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 150)";
    const at = `${cutoff} - i * ${MIN}`;
    await execOn(
      rigged.path,
      `${numbers} INSERT INTO request_rows (requestId, requester, platform, requestedAt, probe) SELECT 'r' || i, 'alice', 'ios', ${at}, 0 FROM n`,
      `${numbers} INSERT INTO device_fact_rows (at, kind) SELECT ${at}, 'boot' FROM n`,
      `${numbers} INSERT INTO gaps (at) SELECT ${at} FROM n`,
      `${numbers} INSERT INTO held_leases (workerId, leaseId, platform, at) SELECT 'w1', 'l' || i, 'ios', ${at} FROM n`,
      ...["", "w1"].flatMap((worker) =>
        ["all", "ios"].map(
          (platform) =>
            `${numbers} INSERT INTO minute_rows (workerId, platform, minute, knownMs) SELECT '${worker}', '${platform}', ${at}, 0 FROM n`,
        ),
      ),
    );
    const tables = ["request_rows", "device_fact_rows", "gaps", "held_leases", "minute_rows"];
    const total = () =>
      count(
        rigged,
        `SELECT ${tables.map((table) => `(SELECT count(*) FROM ${table})`).join(" + ")} AS n`,
      );

    const seeded = await total();
    let left = seeded;
    let most = 0;
    rigged.clock.advance(HOUR - 1);
    for (const step of [1, ...Array.from({ length: 20 }, () => 15)]) {
      rigged.clock.advance(step);
      const now = await total();
      most = Math.max(most, left - now);
      left = now;
    }
    await rigged.history.stop();

    expect(seeded).toBe(8 * 151);
    expect(most).toBe(100);
    expect(left).toBe(8);
  });

  it.each([
    [
      "waiting request",
      (r: Rig, name: string) => r.emit("lease.requested", requested(name)),
      { column: "waitingLast", worker: "" },
    ],
    [
      "held lease",
      (r: Rig, name: string) => r.relay("w1", "lease.granted", granted(`L-${name}`, `X-${name}`)),
      { column: "leasesHeldLast", worker: "w1" },
    ],
  ])(
    "a %s whose row the hourly prune deleted is not in the next count",
    async (_what, add, { column, worker }) => {
      const rigged = await rig({ fleet: true, metricsRetention: DAY });
      add(rigged, "OLD");
      rigged.clock.advance(DAY + 2 * HOUR);
      // why: a level that does not change writes no row, so two come after the one that went.
      add(rigged, "A");
      add(rigged, "B");
      const last = await count(
        rigged,
        `SELECT ${column} AS n FROM minute_rows WHERE workerId = '${worker}' AND platform = 'ios' ORDER BY minute DESC LIMIT 1`,
      );
      await rigged.history.stop();
      expect(last).toBe(2);
    },
  );

  it("prune deletes request, minute, device fact and held lease rows older than metrics.retention and keeps one at the cutoff, at start and one hour later", async () => {
    const retention = 10 * DAY;
    const cutoff = T0;
    const first = await rig({
      at: cutoff - 5 * MIN,
      eventRetention: DAY,
      fleet: true,
      metricsRetention: retention,
    });
    const mark = (at: number, name: string): void => {
      first.at(at);
      first.emit("lease.requested", requested(`R-${name}`));
      first.emit(
        "device.ready",
        eventPayload("device.ready", { bootDuration: 5, deviceId: `d-${name}`, platform: "ios" }),
      );
      first.relay("w1", "lease.granted", granted(`L-${name}`, `X-${name}`));
      first.emit("daemon.stopping", eventPayload("daemon.stopping", { reason: name }));
      first.emit("capacity.changed", capacity({ ios: [1, 0, 4] }));
    };
    mark(cutoff - 1_000, "old");
    mark(cutoff, "edge");
    mark(cutoff + HOUR, "new");
    await first.history.stop();

    const second = await rig({
      at: cutoff + retention,
      directory: first.directory,
      eventRetention: DAY,
      fleet: true,
      metricsRetention: retention,
    });
    const heldSource = async (name: string, workerLeaseId: string) => {
      second.emit("lease.requested", requested(`Q-${name}`));
      second.emit(
        "request.granted",
        eventPayload("request.granted", {
          leaseId: `G-${name}`,
          requestId: `Q-${name}`,
          worker: "w1",
          workerLeaseId,
        }),
      );
      return row(await rowsOf(second), `Q-${name}`).source;
    };
    const minutesOf = async () =>
      (
        await buckets(second, {
          from: cutoff - 2 * MIN,
          platform: "ios",
          to: cutoff + HOUR + MIN,
          workerId: "*",
        })
      ).map((bucket) => bucket.start);
    const afterStart = {
      facts: (await factsOf(second)).map((fact) => fact.deviceId),
      minutes: await minutesOf(),
      requests: (await rowsOf(second)).map((candidate) => candidate.requestId),
    };
    const startSources = [
      await heldSource("start-old", "L-old"),
      await heldSource("start-edge", "L-edge"),
      await heldSource("start-new", "L-new"),
    ];
    second.clock.advance(HOUR);
    const afterHour = {
      facts: (await factsOf(second)).map((fact) => fact.deviceId),
      minutes: await minutesOf(),
      requests: (await rowsOf(second))
        .map((candidate) => candidate.requestId)
        .filter((requestId) => requestId.startsWith("R-")),
    };
    const hourSources = [
      await heldSource("hour-edge", "L-edge"),
      await heldSource("hour-new", "L-new"),
    ];

    expect(afterStart.requests).toEqual(["R-edge", "R-new"]);
    expect(afterStart.facts).toEqual(["d-edge", "d-new"]);
    expect(afterStart.minutes).toEqual([cutoff, cutoff + HOUR]);
    expect(startSources).toEqual([undefined, "warm", "warm"]);
    expect(afterHour).toEqual({
      facts: ["d-new"],
      minutes: [cutoff + HOUR],
      requests: ["R-new"],
    });
    expect(hourSources).toEqual([undefined, "warm"]);
    await second.history.stop();
  });
});
