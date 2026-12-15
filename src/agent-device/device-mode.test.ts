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
    expect(receivedAllocate(rig, 3)).not.toHaveProperty("deviceMode");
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
});

interface DeviceField {
  readonly key: string;
  readonly spec: string;
}

interface Accepted {
  readonly value: Record<string, unknown>;
  readonly spec: unknown;
}

interface DeviceFieldRow {
  readonly accepted: readonly Accepted[];
  readonly field: DeviceField;
  readonly invalid: readonly [string, unknown][];
  // why: `except` and `needs` are read only on a slim lease, so their rows ask on a worker whose default mode is slim.
  readonly slim?: boolean;
}

const deviceFieldRows: readonly DeviceFieldRow[] = [
  {
    accepted: [
      { spec: "full", value: { deviceMode: "full" } },
      { spec: "slim", value: { deviceMode: "slim" } },
    ],
    field: { key: "deviceMode", spec: "mode" },
    invalid: [
      ["fast", "fast"],
      ["1", 1],
    ],
  },
  {
    accepted: [
      { spec: ["store", "other"], value: { deviceExcept: ["store", "other"] } },
      { spec: ["store"], value: { deviceExcept: ["store"] } },
    ],
    field: { key: "deviceExcept", spec: "except" },
    invalid: [
      ["an invalid name", ["Store"]],
      ["a non-list", "store"],
    ],
    slim: true,
  },
  {
    accepted: [
      { spec: ["push"], value: { deviceNeeds: ["push"] } },
      { spec: ["push", "pull"], value: { deviceNeeds: ["push", "pull"] } },
    ],
    field: { key: "deviceNeeds", spec: "needs" },
    invalid: [
      ["an invalid name", ["Push"]],
      ["a non-list", "push"],
    ],
    slim: true,
  },
];

describe("the agent-device front's `deviceExcept` and `deviceNeeds`", () => {
  it.each(deviceFieldRows)(
    "allocate with `$field.key` makes a lease request whose `$field.spec` is it and sends an allocate the agent-device daemon receives without it; `$field.key: null` is absent; each other `$field.key` answers `refused by simlock:` with the message `lease.request` gives it and no lease",
    async ({ accepted, field, invalid, slim }) => {
      const rig = await setUp({
        ...(slim === true ? { defaultMode: "slim" } : {}),
        drivers: (clock) => [iosDriver(clock, ["26.5"])],
        maxRunning: 8,
      });

      const [first, second] = accepted;
      if (first === undefined || second === undefined)
        throw new Error("a row needs two accepted cases");
      await granted(rig, 1, first.value);
      await granted(rig, 2, { [field.key]: null });
      for (const [_label, value] of invalid) {
        const expected = await simlockMessage(rig, {
          [field.spec]: value,
          leaseId: hex(9),
          platform: "ios",
        });
        await refused(
          rig,
          () => allocate(rig, 3, { [field.key]: value }),
          `refused by simlock: ${expected}`,
        );
      }

      expect(await requestedSpecs(rig, hex(1))).toEqual([
        { [field.spec]: first.spec, platform: "ios" },
      ]);
      expect(await requestedSpecs(rig, hex(2))).toEqual([{ platform: "ios" }]);
      expect(receivedAllocate(rig, 1)).not.toHaveProperty(field.key);
      expect(receivedAllocate(rig, 2)).not.toHaveProperty(field.key);
      expect((await leases(rig)).map((lease) => lease.id)).toEqual([hex(1), hex(2)]);
    },
  );
});
