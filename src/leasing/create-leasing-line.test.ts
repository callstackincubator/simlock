import { describe, expect, it } from "vitest";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { NoCapacityError, RequestCancelledError } from "./errors/index.js";
import {
  androidRequest,
  createHarness,
  flush,
  request,
  seedReady,
  settledOrPending,
} from "./test-create-leasing.js";
import { businessEvent } from "../test-support/events.js";

describe("createLeasing: with the warm pool off every waiting request plans (#2037)", () => {
  const twoSlots = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 2, maxRunning: 2 },
    maxRunning: 2,
  };
  const runningLimit = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 2, maxRunning: 1 },
    maxRunning: 2,
  };
  const asking = (requesterId: string, more: Record<string, unknown> = {}) => ({
    ownerId: requesterId,
    requesterId,
    ...more,
  });
  const androidDriver = () =>
    new FakeDriver({
      availableOsVersions: ["36"],
      clock: new FakeClock(1_000),
      platform: "android",
    });
  const iosDriver = (versions = ["26.5"]) =>
    new FakeDriver({
      availableOsVersions: versions,
      clock: new FakeClock(1_000),
      knownModels: [request.model],
      platform: "ios",
    });
  const build = (options: {
    readonly limits: typeof twoSlots;
    readonly versions?: string[];
    readonly warmPoolEnabled?: boolean;
  }) => {
    const driver = iosDriver(options.versions);
    return createHarness({
      driver,
      drivers: [driver, androidDriver()],
      limits: options.limits,
      warmPoolEnabled: options.warmPoolEnabled ?? false,
    });
  };
  type Harness = Awaited<ReturnType<typeof build>>;
  const listing = (harness: Harness) =>
    harness.engine.waitingRequests().map((entry) => ({
      reason: (entry as { reason?: string }).reason,
      requesterId: entry.requesterId,
      stage: entry.stage,
    }));
  const operations = (harness: Harness, operation: string) =>
    harness.driver.calls.filter((call) => call.operation === operation).length;
  const releaseAll = async (harness: Harness, ...holders: { lease: { id: string } }[]) => {
    await Promise.all(holders.map((held) => harness.engine.release(held.lease.id, "explicit")));
    await flush();
  };

  const cases: readonly { readonly name: string; readonly run: () => Promise<void> }[] = [
    {
      name: "two waiting, two slots free at once: two creations in flight together",
      run: async () => {
        const harness = await build({ limits: twoSlots });
        const first = await harness.engine.request(request, asking("holder-1"));
        const second = await harness.engine.request(request, asking("holder-2"));
        void harness.engine.request(request, asking("waiter-1"));
        void harness.engine.request(request, asking("waiter-2"));
        await flush();
        const before = operations(harness, "makeReady");
        harness.driver.hangMakeReady();

        await releaseAll(harness, first, second);

        expect(operations(harness, "makeReady") - before).toBe(2);
      },
    },
    {
      name: "two waiting, one slot free: only the older starts, the other stays queued with its capacity reason",
      run: async () => {
        const harness = await build({ limits: twoSlots });
        const first = await harness.engine.request(request, asking("holder-1"));
        await harness.engine.request(request, asking("holder-2"));
        void harness.engine.request(request, asking("waiter-1"));
        void harness.engine.request(request, asking("waiter-2"));
        await flush();
        const before = operations(harness, "makeReady");
        harness.driver.hangMakeReady();

        await releaseAll(harness, first);

        expect(operations(harness, "makeReady") - before).toBe(1);
        expect(listing(harness).slice(-2)).toEqual([
          { reason: undefined, requesterId: "waiter-1", stage: "starting" },
          { reason: "device-limit", requesterId: "waiter-2", stage: "queued" },
        ]);
      },
    },
    {
      name: "iOS first refused for its running limit, Android second fits: Android is granted, iOS keeps waiting",
      run: async () => {
        const harness = await build({ limits: runningLimit });
        await harness.engine.request(request, asking("holder-ios"));
        const holderAndroid = await harness.engine.request(androidRequest, asking("holder-and"));
        void harness.engine.request(request, asking("waiter-ios"));
        const android = harness.engine.request(androidRequest, asking("waiter-and"));
        await flush();

        await releaseAll(harness, holderAndroid);

        await expect(android).resolves.toMatchObject({ lease: { requesterId: "waiter-and" } });
        expect(listing(harness)).toMatchObject([{ requesterId: "waiter-ios", stage: "queued" }]);
      },
    },
    {
      name: "a shut-down device that serves the second is booted for it while the first creates",
      run: async () => {
        const harness = await build({
          limits: { ...twoSlots, ios: { maxDevices: 4, maxRunning: 2 } },
          versions: ["26.4", "26.5"],
        });
        const shutdown = await seedReady(harness);
        await harness.registry.transitionDevice(
          shutdown.id,
          "shutdown",
          businessEvent("device.shutdown", { deviceId: shutdown.id, initiator: "lease-engine" }),
        );
        const old = { ...request, osVersion: "26.4" };
        const first = await harness.engine.request(old, asking("holder-1"));
        const second = await harness.engine.request(old, asking("holder-2"));
        void harness.engine.request(old, asking("waiter-1"));
        void harness.engine.request(request, asking("waiter-2"));
        await flush();
        const provisions = operations(harness, "provision");
        const boots = operations(harness, "makeReady");
        harness.driver.hangMakeReady();

        await releaseAll(harness, first, second);

        expect(operations(harness, "provision") - provisions).toBe(1);
        expect(operations(harness, "makeReady") - boots).toBe(2);
      },
    },
    {
      name: "a waiting request cancelled while the one ahead creates: the one behind it plans",
      run: async () => {
        const harness = await build({ limits: twoSlots });
        const first = await harness.engine.request(request, asking("holder-1"));
        await harness.engine.request(request, asking("holder-2"));
        void harness.engine.request(request, asking("waiter-1"));
        const cancelled = harness.engine.request(request, asking("waiter-2"));
        void harness.engine.request(request, asking("waiter-3"));
        await flush();
        harness.driver.hangMakeReady();
        await releaseAll(harness, first);

        await expect(harness.engine.cancelPending("waiter-2")).resolves.toBe("cancelled");
        await expect(cancelled).rejects.toBeInstanceOf(RequestCancelledError);
        await flush();

        expect(listing(harness).slice(-2)).toEqual([
          { reason: undefined, requesterId: "waiter-1", stage: "starting" },
          { reason: "device-limit", requesterId: "waiter-3", stage: "queued" },
        ]);
      },
    },
    {
      name: "a request admitted first that finishes resolving after a later one: the one admitted first starts, the queue lists in admission order",
      run: async () => {
        const harness = await build({ limits: twoSlots });
        const first = await harness.engine.request(request, asking("holder-1"));
        await harness.engine.request(request, asking("holder-2"));
        // why: an OS range reads the catalog before it enqueues, an exact one does not, so this request is admitted first and enqueues last.
        void harness.engine.request({ ...request, osVersion: ">=26" }, asking("admitted-first"));
        void harness.engine.request(request, asking("enqueued-first"));
        await flush();
        harness.driver.hangMakeReady();

        await releaseAll(harness, first);

        expect(listing(harness).slice(-2)).toEqual([
          { reason: undefined, requesterId: "admitted-first", stage: "starting" },
          { reason: "device-limit", requesterId: "enqueued-first", stage: "queued" },
        ]);
      },
    },
    {
      name: "a new request while one waits and a slot is free: it plans at once",
      run: async () => {
        const harness = await build({ limits: runningLimit });
        await harness.engine.request(request, asking("holder"));
        void harness.engine.request(request, asking("waiter"));
        await flush();

        await expect(
          harness.engine.request(androidRequest, asking("newcomer")),
        ).resolves.toMatchObject({ lease: { requesterId: "newcomer" } });
      },
    },
  ];

  it("plans each waiting request in line order against the capacity the earlier ones left, and a new request at once", async () => {
    for (const { name, run } of cases) {
      await run().catch((error: unknown) => {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });

  it("refuses a --no-wait request NO_CAPACITY behind-earlier-request while a virtual request waits queued or starting, and plans as today with the line empty", async () => {
    const waitingStates = [
      {
        name: "queued",
        setup: async () => {
          const harness = await build({ limits: runningLimit });
          await harness.engine.request(request, asking("holder"));
          void harness.engine.request(request, asking("waiter"));
          await flush();
          return harness;
        },
      },
      {
        name: "starting",
        setup: async () => {
          const harness = await build({ limits: twoSlots });
          const first = await harness.engine.request(request, asking("holder-1"));
          await harness.engine.request(request, asking("holder-2"));
          void harness.engine.request(request, asking("waiter"));
          await flush();
          harness.driver.hangMakeReady();
          await releaseAll(harness, first);
          expect(listing(harness).map((entry) => entry.stage)).toEqual(["starting"]);
          return harness;
        },
      },
    ];
    for (const { name, setup } of waitingStates) {
      const harness = await setup();
      const refused = await harness.engine
        .request(androidRequest, asking("no-wait", { noWait: true }))
        .catch((error: unknown) => error);
      expect(refused, name).toBeInstanceOf(NoCapacityError);
      expect(refused, name).toMatchObject({ reason: "behind-earlier-request" });
    }

    const empty = await build({ limits: runningLimit });
    await expect(
      empty.engine.request(request, asking("alone", { noWait: true })),
    ).resolves.toMatchObject({ lease: { requesterId: "alone" } });
  });
  it("lists each queued virtual request with its own reason, never behind-earlier-request, with the pool off", async () => {
    const harness = await build({ limits: runningLimit });
    await harness.engine.request(request, asking("holder"));
    void harness.engine.request(request, asking("first"));
    void harness.engine.request(request, asking("second"));
    await flush();

    expect(listing(harness)).toEqual([
      { reason: "platform-running-limit", requesterId: "first", stage: "queued" },
      { reason: "platform-running-limit", requesterId: "second", stage: "queued" },
    ]);
  });

  it("with the pool on only the first in line plans, the second is listed behind-earlier-request, and each request gets one device", async () => {
    const harness = await build({ limits: twoSlots, warmPoolEnabled: true });
    await harness.engine.convergeRunningCapacity();
    const first = await harness.engine.request(request, asking("holder-1"));
    const second = await harness.engine.request(request, asking("holder-2"));
    const one = harness.engine.request(request, asking("waiter-1"));
    const two = harness.engine.request(request, asking("waiter-2"));
    await flush();
    expect(listing(harness).map((entry) => entry.reason)).toEqual([
      "device-limit",
      "behind-earlier-request",
    ]);
    const before = operations(harness, "provision");

    await releaseAll(harness, first, second);
    await Promise.all([one, two]);

    expect(operations(harness, "provision") - before).toBe(2);
  });
});

describe("createLeasing: a priority from the worker's admission command (ADR 0129)", () => {
  const runningLimit = {
    android: { maxDevices: 1, maxRunning: 1 },
    ios: { maxDevices: 2, maxRunning: 1 },
    maxRunning: 2,
  };
  const build = (warmPoolEnabled: boolean) => {
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock: new FakeClock(1_000),
      knownModels: [request.model],
      platform: "ios",
    });
    const android = new FakeDriver({
      availableOsVersions: ["36"],
      clock: new FakeClock(1_000),
      platform: "android",
    });
    return createHarness({
      driver,
      drivers: [driver, android],
      limits: runningLimit,
      warmPoolEnabled,
    });
  };
  const asking = (requesterId: string, priority = 0) => ({
    ownerId: requesterId,
    requesterId,
    ...(priority === 0 ? {} : { priority }),
  });

  it("with the pool on, a request ranked ahead of a blocked first request plans at once", async () => {
    const harness = await build(true);
    await harness.engine.request(request, asking("holder"));
    void harness.engine.request(request, asking("blocked"));
    await flush();

    const urgent = harness.engine.request(androidRequest, asking("urgent", 10));

    expect(await settledOrPending(urgent)).toMatchObject({ lease: { requesterId: "urgent" } });
    expect(harness.engine.waitingRequests().map((entry) => entry.requesterId)).toEqual(["blocked"]);
  });

  it("reports lease.queued with the place the priority gives, as the queued progress does", async () => {
    const harness = await build(false);
    await harness.engine.request(request, asking("holder"));
    void harness.engine.request(request, asking("low"));
    await flush();
    const progress: unknown[] = [];

    void harness.engine.request(request, {
      ...asking("high", 10),
      onProgress: (update: { stage: string; queuePosition?: number }) => {
        if (update.stage === "queued") progress.push(update.queuePosition);
      },
    });
    await flush();

    const queued = harness.bus
      .replay()
      .filter((event) => event.event === "lease.queued")
      .map((event) => (event.payload as { queuePosition: number }).queuePosition);
    expect(queued).toEqual([1, 1]);
    expect(progress).toEqual([1]);
  });
});
