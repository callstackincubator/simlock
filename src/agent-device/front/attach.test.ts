import { describe, expect, it, vi } from "vitest";

import type { Identity } from "../../auth/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { NoopLogger } from "../../ports/logging/index.js";
import { attach } from "./attach.js";
import { AttachedMap } from "./attached-map.js";
import type { FrontContext } from "./context.js";
import { FrontMap } from "./front-map.js";
import type { AdoptableLease, LinkStatus } from "./host-link.js";

const handover: Identity = {
  ambient: false,
  name: "agent",
  principal: "tok_one",
  role: "agent",
  scope: { grantedAt: 1_000, handoverId: "hov_1", leaseId: "lse_1" },
  via: "token",
};
const device: AdoptableLease = {
  address: "udid-1",
  leaseId: "lse_1",
  model: "iPhone 16",
  platform: "ios",
  target: "mobile",
  ttlDeadline: 90_000,
  ttlMs: 60_000,
};
const running: LinkStatus = { leaseMaxTtlMs: 600_000, platforms: ["ios"], state: "running" };
const failed = JSON.stringify({
  error: { code: -32_000, data: { code: "COMMAND_FAILED", message: "no" }, message: "no" },
  id: 1,
  jsonrpc: "2.0",
});

const ownerEntry = {
  address: "udid-1",
  deadline: 90_000,
  identity: { ...handover, scope: undefined } as unknown as Identity,
  ttlMs: 60_000,
};

interface LinkDouble {
  agentDeviceOutlivesFront?: boolean | undefined;
  adoptable?: () => readonly AdoptableLease[];
  attachedLease: () => AdoptableLease | undefined;
  status: () => Promise<LinkStatus>;
}

function setUp(link: LinkDouble) {
  const clock = new FakeClock(1_000);
  const forward = vi.fn(() => Promise.resolve(new Response(failed)));
  const context = {
    attached: new AttachedMap(),
    clock,
    link: { ...link, forward },
    logger: new NoopLogger(),
    map: new FrontMap(clock),
    scoped: { leaseId: "lse_1", ownerMap: new FrontMap(clock) },
  } as unknown as FrontContext;
  const owner = (context.scoped as { ownerMap: FrontMap }).ownerMap;
  const open = async () => {
    const response = await attach(context, {
      call: {
        body: {},
        id: 1,
        kind: "request",
        method: "agent_device.lease.allocate",
        params: { clientId: "c", leaseId: "0".repeat(31) + "1", leaseProvider: "proxy" },
        text: "",
      },
      identity: handover,
      request: new Request("http://front.test/rpc", { method: "POST" }),
    });
    const body = (await response?.json()) as {
      error?: { data?: { details?: { reason?: string } }; message?: string };
    };
    return { message: body.error?.message, reason: body.error?.data?.details?.reason };
  };
  return { forward, open, owner };
}

// why: the front's `attach` is one part of the front, and these answers show on a call only when the link's view changes between the front's own checks, which the rigs' real links never do.
describe("the handed-over lease's open", () => {
  it("answers ended when the link no longer holds the lease and the worker is reachable, and unreachable when it is not, sending nothing either way", async () => {
    const held = setUp({
      attachedLease: () => device,
      status: () => Promise.resolve(running),
    });
    expect((await held.open()).message).toBe("no");
    expect(held.forward).toHaveBeenCalledTimes(1);

    for (const [state, reason] of [
      ["running", "LEASE_ENDED_BY_HOST"],
      ["unreachable", "WORKER_UNREACHABLE"],
    ] as const) {
      const gone = setUp({
        attachedLease: () => undefined,
        status: () => Promise.resolve(state === "running" ? running : { state }),
      });

      expect((await gone.open()).reason).toBe(reason);
      expect(gone.forward).not.toHaveBeenCalled();
    }
  });

  it("is refused as already open while the owner's agent-device lease on the lease's own id is held, which a link whose agent-device outlives the front lists after a restart, and goes on when none is", async () => {
    const link = (outlives: boolean | undefined, listed: readonly AdoptableLease[]) =>
      setUp({
        adoptable: () => listed,
        agentDeviceOutlivesFront: outlives,
        attachedLease: () => device,
        status: () => Promise.resolve(running),
      });
    const refused = "refused: lease lse_1 is already open in agent-device; close it first";

    const listed = link(true, [device]);
    expect((await listed.open()).message).toBe(refused);
    expect(listed.forward).not.toHaveBeenCalled();

    const live = link(false, []);
    live.owner.add("lse_1", ownerEntry);
    expect((await live.open()).message).toBe(refused);
    const waiting = link(false, []);
    waiting.owner.startWaiting("lse_1");
    expect((await waiting.open()).message).toBe(refused);

    const rebuilt = link(true, [device]);
    rebuilt.owner.add("lse_1", { ...ownerEntry, adopted: true });
    expect((await rebuilt.open()).message).toBe(refused);

    const ended = link(true, [device]);
    ended.owner.add("lse_1", ownerEntry);
    ended.owner.markEnded("lse_1");

    // why: after a worker restart the owner's next call rebuilds its entry from the registry, though agent-device restarted and holds nothing.
    const adoptedOnWorker = link(false, [device]);
    adoptedOnWorker.owner.add("lse_1", { ...ownerEntry, adopted: true });
    for (const rig of [
      ended,
      adoptedOnWorker,
      link(false, [device]),
      link(undefined, [device]),
      link(true, []),
      link(true, [{ ...device, leaseId: "lse_2" }]),
    ]) {
      expect((await rig.open()).message).toBe("no");
      expect(rig.forward).toHaveBeenCalledTimes(1);
    }
  });
});
