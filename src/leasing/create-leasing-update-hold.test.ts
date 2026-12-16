import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { describe, expect, it } from "vitest";
import { createHarness, flush, request } from "./test-create-leasing.js";
import { DaemonUpdatingError } from "./errors/index.js";

const asking = (requesterId: string) => ({ ownerId: requesterId, requesterId });
const twoDevices = {
  android: { maxDevices: 1, maxRunning: 1 },
  ios: { maxDevices: 2, maxRunning: 2 },
  maxRunning: 3,
};

describe("createLeasing: holdForUpdateIfIdle (ADR 0125 §4)", () => {
  it("takes the update hold only when no lease is held and no request waits, and never refuses a request to wait for idle", async () => {
    const idle = await createHarness();
    await expect(idle.engine.leasing.holdForUpdateIfIdle()).resolves.toBe(true);
    await expect(idle.engine.request(request, asking("next"))).rejects.toBeInstanceOf(
      DaemonUpdatingError,
    );

    const held = await createHarness({ limits: twoDevices });
    await held.engine.request(request, asking("holder"));
    await expect(held.engine.leasing.holdForUpdateIfIdle()).resolves.toBe(false);
    await expect(held.engine.request(request, asking("next"))).resolves.toMatchObject({
      lease: { id: expect.any(String) },
    });

    // why: no lease is held yet, so only the request in flight and the one queued behind it tell the hold the worker is not idle.
    const clock = new FakeClock(1_000);
    const driver = new FakeDriver({
      availableOsVersions: ["26.5"],
      clock,
      latencyMs: { provision: 50 },
      platform: "ios",
    });
    const waiting = await createHarness({ driver });
    const first = waiting.engine.request(request, asking("first")).catch((error: unknown) => error);
    await flush();
    const queued = waiting.engine.request(request, asking("next")).catch((error: unknown) => error);
    await flush();
    expect(waiting.engine.waitingRequests()).toHaveLength(2);
    await expect(waiting.engine.leasing.holdForUpdateIfIdle()).resolves.toBe(false);
    await advanceUntil(clock, first, { withinMs: 1_000, stepMs: 50 });
    const granted = await first;
    expect(granted).toMatchObject({ lease: { id: expect.any(String) } });
    expect(waiting.engine.waitingRequests()).toHaveLength(1);
    await waiting.engine.release((granted as { lease: { id: string } }).lease.id, "explicit");
    await advanceUntil(clock, queued, { withinMs: 1_000, stepMs: 50 });
    await expect(queued).resolves.toMatchObject({ lease: { id: expect.any(String) } });
  });
});
