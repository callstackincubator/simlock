import { describe, expect, it } from "vitest";

import {
  adminSession,
  allocate,
  forwarded,
  granted,
  hex,
  iosDriver,
  leases,
  receivedAllocate,
  refused,
  requestedSpecs,
  runCommand,
  setUp,
  simlockMessage,
  type Rig,
} from "./test-support.js";

async function grantedMode(rig: Rig, n: number): Promise<unknown> {
  const lease = (await leases(rig)).find((entry) => entry.id === hex(n));
  const devices = (await rig.daemon.dispatch(
    "list.get",
    { kind: "devices" },
    adminSession,
  )) as unknown as readonly { readonly id: string; readonly mode?: string }[];
  return devices.find((device) => device.id === lease?.deviceId)?.mode;
}

describe("the agent-device front's `deviceMode`", () => {
  it('allocate with `deviceMode` "full" or "slim" makes a lease request whose `mode` is it, grants a device of that mode, and sends an allocate the agent-device daemon receives without it; `deviceMode: null` is absent; any other `deviceMode` answers `refused by simlock:` with the message `lease.request` gives it and no lease', async () => {
    const rig = await setUp({
      drivers: (clock) => [iosDriver(clock, ["26.5"])],
      maxRunning: 8,
    });

    await granted(rig, 1, { deviceMode: "full" });
    await granted(rig, 2, { deviceMode: "slim" });
    await granted(rig, 3, { deviceMode: null });
    for (const deviceMode of ["fast", 1]) {
      const expected = await simlockMessage(rig, {
        leaseId: hex(9),
        mode: deviceMode,
        platform: "ios",
      });
      await refused(rig, () => allocate(rig, 4, { deviceMode }), `refused by simlock: ${expected}`);
    }

    expect(await requestedSpecs(rig, hex(1))).toEqual([{ mode: "full", platform: "ios" }]);
    expect(await requestedSpecs(rig, hex(2))).toEqual([{ mode: "slim", platform: "ios" }]);
    expect(await requestedSpecs(rig, hex(3))).toEqual([{ platform: "ios" }]);
    expect(await grantedMode(rig, 1)).toBe("full");
    expect(await grantedMode(rig, 2)).toBe("slim");
    expect(receivedAllocate(rig, 1)).not.toHaveProperty("deviceMode");
    expect(receivedAllocate(rig, 2)).not.toHaveProperty("deviceMode");
    expect((await leases(rig)).map((lease) => lease.id)).toEqual([hex(1), hex(2), hex(3)]);
  });

  it("a command with `deviceMode`, `deviceExcept` or `deviceNeeds` on `flags`, on `input` or inside a batch step reaches agent-device without it", async () => {
    const rig = await setUp();
    await granted(rig, 1);
    const sent = {
      deviceExcept: ["store"],
      deviceMode: "full",
      deviceNeeds: ["push"],
      platform: "ios",
    };

    const onFlags = await forwarded(rig, () => runCommand(rig, "snapshot", 1, { flags: sent }));
    const onInput = await forwarded(rig, () => runCommand(rig, "snapshot", 1, { input: sent }));
    const inStep = await forwarded(rig, () =>
      runCommand(rig, "batch", 1, {
        flags: { batchSteps: [{ command: "snapshot", flags: sent }] },
      }),
    );

    expect(onFlags["flags"]).toEqual({ platform: "ios" });
    expect(onInput["input"]).toEqual({ platform: "ios" });
    const steps = (inStep["flags"] as { batchSteps: { flags: unknown }[] }).batchSteps;
    expect(steps[0]?.flags).toEqual({ platform: "ios" });
  });

  it("allocate with `deviceExcept` makes a lease request whose `except` is it and sends an allocate the agent-device daemon receives without it; `deviceExcept: null` is absent; an invalid name or a non-list answers `refused by simlock:` with the message `lease.request` gives it and no lease", async () => {
    const rig = await setUp({
      drivers: (clock) => [iosDriver(clock, ["26.5"])],
      maxRunning: 8,
    });

    await granted(rig, 1, { deviceExcept: ["store", "other"], deviceMode: "slim" });
    await granted(rig, 2, { deviceExcept: null, deviceMode: "slim" });
    for (const deviceExcept of [["Store"], "store"]) {
      const expected = await simlockMessage(rig, {
        except: deviceExcept,
        leaseId: hex(9),
        mode: "slim",
        platform: "ios",
      });
      await refused(
        rig,
        () => allocate(rig, 3, { deviceExcept, deviceMode: "slim" }),
        `refused by simlock: ${expected}`,
      );
    }

    expect(await requestedSpecs(rig, hex(1))).toEqual([
      { except: ["store", "other"], mode: "slim", platform: "ios" },
    ]);
    expect(await requestedSpecs(rig, hex(2))).toEqual([{ mode: "slim", platform: "ios" }]);
    expect(receivedAllocate(rig, 1)).not.toHaveProperty("deviceExcept");
    expect(receivedAllocate(rig, 2)).not.toHaveProperty("deviceExcept");
    expect((await leases(rig)).map((lease) => lease.id)).toEqual([hex(1), hex(2)]);
  });

  it("allocate with `deviceNeeds` makes a lease request whose `needs` is it and sends an allocate the agent-device daemon receives without it; `deviceNeeds: null` is absent; an invalid name or a non-list answers `refused by simlock:` with the message `lease.request` gives it and no lease", async () => {
    const rig = await setUp({
      drivers: (clock) => [iosDriver(clock, ["26.5"])],
      maxRunning: 8,
    });

    await granted(rig, 1, { deviceMode: "slim", deviceNeeds: ["push"] });
    await granted(rig, 2, { deviceMode: "slim", deviceNeeds: null });
    for (const deviceNeeds of [["Push"], "push"]) {
      const expected = await simlockMessage(rig, {
        leaseId: hex(9),
        mode: "slim",
        needs: deviceNeeds,
        platform: "ios",
      });
      await refused(
        rig,
        () => allocate(rig, 3, { deviceMode: "slim", deviceNeeds }),
        `refused by simlock: ${expected}`,
      );
    }

    expect(await requestedSpecs(rig, hex(1))).toEqual([
      { mode: "slim", needs: ["push"], platform: "ios" },
    ]);
    expect(await requestedSpecs(rig, hex(2))).toEqual([{ mode: "slim", platform: "ios" }]);
    expect(receivedAllocate(rig, 1)).not.toHaveProperty("deviceNeeds");
    expect(receivedAllocate(rig, 2)).not.toHaveProperty("deviceNeeds");
    expect((await leases(rig)).map((lease) => lease.id)).toEqual([hex(1), hex(2)]);
  });
});
