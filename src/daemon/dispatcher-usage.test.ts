import { afterEach, describe, expect, it, vi } from "vitest";
import { HOUR, removeUsageRigs, requested, T0, usageRig } from "../history/testing.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

const threads = vi.hoisted(() => ({
  crashOnPost: false,
  posts: [] as unknown[],
  workers: [] as { terminate(): Promise<number> }[],
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class CountingWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      threads.workers.push(this);
    }

    override postMessage(...args: Parameters<InstanceType<typeof actual.Worker>["postMessage"]>) {
      threads.posts.push(args[0]);
      super.postMessage(...args);
      if (threads.crashOnPost) void this.terminate();
    }
  }
  return { ...actual, Worker: CountingWorker };
});

describe("Dispatcher: usage.get", () => {
  afterEach(removeUsageRigs);

  const admin = session({ role: "admin" });

  async function historyWithRows(options: { readonly gatewayLabel?: string } = {}) {
    const rig = await usageRig();
    rig.emit("lease.requested", requested("R1"));
    const gate = { open: true };
    const eventHistory = {
      replay: (input?: { readonly sinceTs?: number }) => rig.history.replay(input),
      replayPage: (input: { readonly beforeId?: string; readonly limit: number }) =>
        rig.history.replayPage(input),
      status: () => ({ ...rig.history.status(), opened: gate.open && rig.history.status().opened }),
    };
    return { eventHistory, gate, rig, ...options };
  }

  it("the worker handler answers HISTORY_NOT_KEPT with oldestTs and the message naming when the figures start when to is 1 ms before the oldest row, and figures when to is that row's time", async () => {
    const { eventHistory, rig } = await historyWithRows();
    const { dispatcher } = await buildDispatcher({ eventHistory, historyPath: rig.historyPath });

    await expect(
      dispatcher.dispatch("usage.get", { from: T0 - 2 * HOUR, to: T0 - 1 }, admin),
    ).rejects.toMatchObject({
      code: "HISTORY_NOT_KEPT",
      details: { oldestTs: T0 },
      message: `The history does not reach back to the end of that window; its figures start at ${new Date(T0).toISOString()}.`,
    });
    await expect(
      dispatcher.dispatch("usage.get", { from: T0 - 2 * HOUR, to: T0 }, admin),
    ).resolves.toMatchObject({ window: { to: T0 } });
  });

  it("the worker handler answers HISTORY_UNAVAILABLE with the message naming daemon.log while history.status().opened is false, after answering figures while it was true", async () => {
    const { eventHistory, gate, rig } = await historyWithRows();
    const { dispatcher } = await buildDispatcher({ eventHistory, historyPath: rig.historyPath });
    const window = { from: T0, to: T0 + HOUR };

    await expect(dispatcher.dispatch("usage.get", window, admin)).resolves.toMatchObject({
      totals: { requests: 1 },
    });
    gate.open = false;
    const before = threads.posts.length;

    await expect(dispatcher.dispatch("usage.get", window, admin)).rejects.toMatchObject({
      code: "HISTORY_UNAVAILABLE",
      message: "The history could not be opened, so no figures can be read; see daemon.log.",
    });
    expect(threads.posts).toHaveLength(before);
  });

  it("usage.get answers INTERNAL to a call in flight when the read thread exits, and answers the next call from a new thread", async () => {
    const { eventHistory, rig } = await historyWithRows();
    const { dispatcher } = await buildDispatcher({ eventHistory, historyPath: rig.historyPath });
    const window = { from: T0, to: T0 + HOUR };
    await expect(dispatcher.dispatch("usage.get", window, admin)).resolves.toMatchObject({
      totals: { requests: 1 },
    });
    const started = threads.workers.length;
    threads.crashOnPost = true;

    try {
      await expect(dispatcher.dispatch("usage.get", window, admin)).rejects.toMatchObject({
        code: "INTERNAL",
      });
    } finally {
      threads.crashOnPost = false;
    }

    await expect(dispatcher.dispatch("usage.get", window, admin)).resolves.toMatchObject({
      totals: { requests: 1 },
    });
    expect(threads.workers.length).toBe(started + 1);
  });
});
