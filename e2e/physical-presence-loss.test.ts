import { describe, expect, it } from "vitest";

import {
  leaseDetached,
  named,
  physicalLeaseArgs,
  queuedAtFirst,
  rowInState,
  setPresence,
  startPresence,
  statusJson,
  until,
  type Grant,
} from "./helpers/physical-presence.js";
import { READY } from "./helpers/physical-state.js";

describe("a leased physical device that is gone for the grace period loses its lease", () => {
  it("a leased physical device scripted not present for the grace period ends its lease: the holder gets lease-lost with reason device-lost, status shows the device absent with no lease, and the events are lease.released (device-lost) then device.absence-detected (previousState leased)", async () => {
    const env = await startPresence([{ seed: READY }]);
    const held = env.cliBackground(physicalLeaseArgs("holder"));
    const grant = JSON.parse(await held.firstStdoutLine(15_000)) as Grant;
    expect(grant.device.id).toBe(READY.id);

    await setPresence(env, READY, { present: false });

    const row = await rowInState(env, READY.id, "absent");
    expect(row?.state).toBe("absent");
    const pushes = await until(
      async () => held.progressEvents().filter((event) => isPush(event, "lease-lost")),
      (list) => list.length > 0,
      5_000,
    );
    expect(pushes[0]).toMatchObject({
      deviceId: READY.id,
      leaseId: grant.lease.id,
      reason: "device-lost",
    });
    expect((await held.waitForExit(5_000)).code).toBe(14);
    expect((await statusJson(env)).leases).toEqual([]);
    const events = await named(env, "lease.released", "device.absence-detected");
    expect(events.map((entry) => entry.event)).toEqual([
      "lease.released",
      "device.absence-detected",
    ]);
    expect(events[0]?.payload).toMatchObject({ leaseId: grant.lease.id, reason: "device-lost" });
    expect(events[1]?.payload).toMatchObject({ deviceId: READY.id, previousState: "leased" });
  });
});

describe("an absent physical device that is back is reclaimed and leasable again", () => {
  it("an absent device scripted present again emits device.returned, then device.reclaimed with strategy uninstall, becomes ready, and a physical request is granted it", async () => {
    const env = await startPresence([{ script: { present: false }, seed: READY }]);
    const absent = await rowInState(env, READY.id, "absent");
    expect(absent?.state).toBe("absent");

    await setPresence(env, READY, { present: true });

    const ready = await rowInState(env, READY.id, "ready");
    expect(ready?.state).toBe("ready");
    const events = await named(env, "device.returned", "device.reclaimed");
    expect(events.map((entry) => entry.event)).toEqual(["device.returned", "device.reclaimed"]);
    expect(events[1]?.payload).toMatchObject({ deviceId: READY.id, strategy: "uninstall" });
    const grant = await leaseDetached(env);
    expect(grant.device.id).toBe(READY.id);
  });

  it("a physical request whose only match is absent is queued, and is granted once the device is back and reclaimed", async () => {
    const env = await startPresence([{ script: { present: false }, seed: READY }]);
    const absent = await rowInState(env, READY.id, "absent");
    expect(absent?.state).toBe("absent");

    const waiter = env.cliBackground(physicalLeaseArgs("waiting-agent"));
    expect(await queuedAtFirst(waiter), "the request is queued, not refused").toBe(true);
    await setPresence(env, READY, { present: true });

    const grant = JSON.parse(await waiter.firstStdoutLine(30_000)) as Grant;
    expect(grant.device.id).toBe(READY.id);
    const events = await named(env, "device.returned", "device.reclaimed", "lease.granted");
    expect(events.map((entry) => entry.event)).toEqual([
      "device.returned",
      "device.reclaimed",
      "lease.granted",
    ]);
  });
});

function isPush(event: unknown, push: string): boolean {
  return (event as { push?: string }).push === push;
}
