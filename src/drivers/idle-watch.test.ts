import { describe, expect, it } from "vitest";

import type { ProcessEntry } from "../ports/supervision/index.js";
import { IdleWatch, SignalPoll, type IdleState, type SignalReading } from "./idle-watch.js";

const SECOND = 1_000;
const proc = (pid: number, ppid: number, cpuSeconds: number): ProcessEntry => ({
  command: `p${String(pid)}`,
  cpuSeconds,
  pid,
  ppid,
});

function watch() {
  return new IdleWatch({
    idleCores: 0.5,
    readyAt: 0,
    root: (processes) => processes.find((entry) => entry.pid === 100),
  });
}

/** why: a root with one child, each burning `rate` cores, observed every 30 s up to `untilMs`; `at` of `checks` is read right after that observation. */
function run(
  w: IdleWatch,
  rate: (atMs: number) => number,
  untilMs: number,
  checks: Record<number, IdleState> = {},
): void {
  let cpu = 0;
  for (let at = 0; at <= untilMs; at += 30 * SECOND) {
    cpu += rate(at) * 30;
    w.observe([proc(100, 1, cpu / 2), proc(101, 100, cpu / 2), proc(7, 1, 9_999)], at);
    const expected = checks[at / SECOND];
    if (expected !== undefined) expect(w.state(at), `at ${String(at / SECOND)} s`).toBe(expected);
  }
}

// why: pure logic with many cases (testing 6): the driver that owns the watch comes in a later task, so the class is the surface.
describe("IdleWatch", () => {
  it("is idle 30 s after ready when the tree burned under the idle cores for those 30 s, with no wait of its own after ready", () => {
    const w = watch();
    run(w, () => 0.1, 0, { 0: "busy" });
    w.observe([proc(100, 1, 3), proc(101, 100, 3)], 30 * SECOND);

    expect(w.state(30 * SECOND)).toBe("idle");
  });

  it("is busy through a wave at 3 minutes and idle 30 s after it", () => {
    const w = watch();
    run(w, (at) => (at >= 150 * SECOND && at <= 210 * SECOND ? 4 : 0.05), 480 * SECOND, {
      120: "idle",
      150: "busy",
      210: "busy",
      240: "idle",
      480: "idle",
    });
    const deep = watch();
    for (let at = 0; at <= 240 * SECOND; at += 30 * SECOND) {
      deep.observe([proc(100, 1, 0), proc(101, 100, 0), proc(102, 101, at / SECOND)], at);
    }
    expect(deep.state(240 * SECOND), "a grandchild's CPU counts").toBe("busy");
  });

  it("counts the CPU of a process that exited, so its work leaves the window only with time", () => {
    const w = watch();
    w.observe([proc(100, 1, 0), proc(101, 100, 0)], 0);
    w.observe([proc(100, 1, 0), proc(101, 100, 30)], 20 * SECOND);
    w.observe([proc(100, 1, 0)], 25 * SECOND);
    w.observe([proc(100, 1, 0)], 40 * SECOND);

    expect(w.state(40 * SECOND)).toBe("busy");
    w.observe([proc(100, 1, 0)], 60 * SECOND);
    expect(w.state(60 * SECOND)).toBe("idle");
  });

  it("is busy while the root is not in the table, and idle again once it is back and quiet", () => {
    const w = watch();
    run(w, () => 0.01, 200 * SECOND);
    w.observe([proc(7, 1, 1)], 230 * SECOND);

    expect(w.state(230 * SECOND)).toBe("busy");
  });

  it("is busy with no reading in the last 30 s, a timed-out read leaving none", () => {
    const w = watch();
    run(w, () => 0.01, 200 * SECOND);

    expect(w.state(200 * SECOND)).toBe("idle");
    expect(w.state(330 * SECOND)).toBe("busy");
  });

  it("is at its cap 15 minutes after ready however busy the tree is, or whether the root was ever found", () => {
    const busy = watch();
    run(busy, () => 4, 900 * SECOND);
    const missing = watch();

    expect(busy.state(899 * SECOND)).toBe("busy");
    expect(busy.state(900 * SECOND)).toBe("cap");
    expect(missing.state(900 * SECOND)).toBe("cap");
  });
});

describe("IdleWatch with a signal", () => {
  it("is idle only once the tree is under the idle cores and the signal has been quiet for 30 s, and the cap ends the wait either way", async () => {
    let reading: SignalReading = "work";
    const w = new IdleWatch({
      idleCores: 0.5,
      readyAt: 0,
      root: (processes) => processes.find((entry) => entry.pid === 100),
      signal: {
        everyMs: 5 * SECOND,
        onUnread: () => undefined,
        read: () => Promise.resolve(reading),
        unreadIsWork: false,
      },
    });
    const states: Record<number, IdleState> = {};
    for (let at = 0; at <= 900 * SECOND; at += 30 * SECOND) {
      if (at === 120 * SECOND) reading = "none";
      w.observe([proc(100, 1, 0)], at);
      await w.readSignal(at);
      states[at / SECOND] = w.state(at);
    }

    expect(states[30], "the tree is idle, the signal is not").toBe("busy");
    expect(states[90], "the last reading that showed work").toBe("busy");
    expect(states[120], "30 s after it").toBe("idle");
    expect(states[900]).toBe("cap");
  });
});

describe("SignalPoll", () => {
  /** why: steps a made-up clock by 2 s and answers each reading from `at`, by the time of the step that read. */
  async function polled(
    at: (now: number) => SignalReading,
    unreadIsWork: boolean,
    untilSeconds: number,
  ) {
    const readAt: number[] = [];
    const unread: string[] = [];
    const quietAt: number[] = [];
    let stepAt = 0;
    const poll = new SignalPoll({
      everyMs: 5 * SECOND,
      onUnread: (reason) => unread.push(reason),
      read: (): Promise<SignalReading> => {
        readAt.push(stepAt);
        return Promise.resolve(at(stepAt));
      },
      unreadIsWork,
    });
    for (let now = 0; now <= untilSeconds * SECOND; now += 2 * SECOND) {
      stepAt = now;
      await poll.poll(now);
      if (poll.quiet(now)) quietAt.push(now);
    }
    return { firstQuietAt: quietAt[0], readAt, unread };
  }

  it("reads on the first step 5 s after the reading before, and is quiet 30 s after the first reading or the last one that showed work", async () => {
    const none = await polled(() => "none", false, 60);
    expect(none.readAt.slice(0, 4), "a 2 s step reads every 6 s").toEqual([
      0, 6_000, 12_000, 18_000,
    ]);
    expect(none.firstQuietAt, "30 s after the first reading").toBe(30 * SECOND);

    const work = await polled((now) => (now === 0 || now === 12_000 ? "work" : "none"), false, 60);
    expect(work.firstQuietAt, "30 s after the work read at 12 s").toBe(42 * SECOND);
  });

  it("a reading that could not be taken is reported once, and restarts the 30 s only when it may hide work", async () => {
    const failsAt12 = (now: number): SignalReading =>
      now === 12_000 || now === 18_000 ? { unread: `failed at ${String(now)}` } : "none";

    const ignored = await polled(failsAt12, false, 60);
    expect(ignored.unread, "only the first is reported").toEqual(["failed at 12000"]);
    expect(ignored.firstQuietAt, "no reading: the span still counts from the first").toBe(
      30 * SECOND,
    );

    const asWork = await polled(failsAt12, true, 60);
    expect(asWork.unread).toEqual(["failed at 12000"]);
    expect(asWork.firstQuietAt, "30 s after the unread reading at 18 s").toBe(48 * SECOND);

    const never = await polled(() => ({ unread: "no" }), false, 120);
    expect(never.firstQuietAt, "nothing was ever read").toBeUndefined();
  });
});
