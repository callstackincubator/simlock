import { describe, expect, it } from "vitest";

import type { VirtualSpec } from "../../dist/driver-api/index.js";
import { OutOfProcessFakeDriver, type FakeDriverClock } from "./fake-driver.js";

const CLOCK: FakeDriverClock = {
  cancel: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
  setTimer: (delayMs, callback) => setTimeout(callback, delayMs),
};

const SPEC: VirtualSpec = {
  model: "iPhone 16",
  osVersion: "18.4",
  physical: false,
  platform: "ios",
};

function daemonProcess(): OutOfProcessFakeDriver {
  return new OutOfProcessFakeDriver({
    clock: CLOCK,
    logPath: undefined,
    platform: "ios",
    scriptPath: undefined,
  });
}

// why: an ordering the surface cannot force: through a daemon, the old device's destroy lands
// before the new device's boot only when the startup reclaim wins the race (#2060). Each daemon
// process builds its own fake, so a restart is a second instance; a real driver's ids (simctl
// UDIDs, `simlock_<id>` AVDs) never repeat across processes.
describe("the out-of-process fake driver across a daemon restart", () => {
  it("gives every device the next daemon makes an id no device of the last daemon has, before and after that device's destroy, and boots the one made after it", async () => {
    const earlier = await daemonProcess().provision(SPEC);
    const restarted = daemonProcess();

    const beside = await restarted.provision(SPEC);
    await restarted.destroy({ ...earlier, physical: false });
    const fresh = await restarted.provision(SPEC);

    expect([beside.deviceId, fresh.deviceId].filter((id) => id === earlier.deviceId)).toEqual([]);
    await expect(
      restarted.makeReady(fresh, { mode: "full", purpose: "prepare" }),
    ).resolves.toMatchObject({ deviceId: fresh.deviceId });
  });
});
