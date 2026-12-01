import { describe, expect, it } from "vitest";

import type { Identity } from "../../auth/index.js";
import type { ModuleRegistryView } from "../../modules/index.js";
import { AgentDeviceHost } from "../host/host.js";
import { ATTACH_HEADER } from "../shared/paths.js";
import { workerTenant } from "../shared/tenant.js";
import { FakeAgentDevice } from "../testing.js";
import { RoutedHostLink } from "./host-link.js";

const handover: Identity = {
  ambient: false,
  name: "agent",
  principal: "tok_one",
  role: "agent",
  scope: { grantedAt: 1_000, handoverId: "hov_1", leaseId: "lse_1" },
  via: "token",
};

function registryOf(physical: boolean, requesterId = "coordinator"): ModuleRegistryView {
  return {
    snapshot: {
      devices: [
        {
          address: "emulator-5554",
          driverDeviceId: "R58Y61A60HN",
          id: "dev_1",
          spec: { model: "Pixel 8", physical, platform: "android" },
        },
      ],
      leases: [
        {
          deviceId: "dev_1",
          grantedAt: 1_000,
          id: "lse_1",
          ownerId: "tok_one",
          requesterId,
          ttlDeadline: 10_000,
          ttlMs: 9_000,
        },
      ],
    },
  } as unknown as ModuleRegistryView;
}

function link(physical: boolean, requesterId?: string) {
  const simulators = new FakeAgentDevice();
  const phones = new FakeAgentDevice();
  return {
    link: new RoutedHostLink(
      {
        phones: new AgentDeviceHost(phones, ["android"]),
        simulators: new AgentDeviceHost(simulators, ["android"]),
      },
      registryOf(physical, requesterId),
    ),
    phones,
    simulators,
  };
}

function snapshot(): Request {
  return new Request("http://worker.test/v1/agent-device/rpc", {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "agent_device.command",
      params: { command: "snapshot", positionals: [] },
    }),
    headers: { "content-type": "application/json", [ATTACH_HEADER]: "lse_1" },
    method: "POST",
  });
}

async function replied(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: { message?: string } };
  return body.error?.message;
}

// why: the front checks the phone daemon before it forwards, so a daemon that went down after that check shows only on the link itself.
describe("the routed link's call on a handed-over lease", () => {
  it("answers 'not available' with the phone daemon's reason when the lease is on a phone and that daemon is down, and sends the simulator daemon nothing", async () => {
    const up = link(true);
    expect(await replied(await up.link.forward(snapshot(), handover))).toBeUndefined();
    expect(up.phones.rpcRequests("agent_device.command")).toHaveLength(1);

    const down = link(true);
    down.phones.setUnavailable("agent-device phone daemon stopped");

    const message = await replied(await down.link.forward(snapshot(), handover));

    expect(message).toBe(
      "agent-device is not available on this simlock: phone daemon: agent-device phone daemon stopped",
    );
    expect(down.phones.rpcRequests("agent_device.command")).toHaveLength(0);
    expect(down.simulators.rpcRequests("agent_device.command")).toHaveLength(0);
  });

  it("holds a call to the handed-over lease its header names only for a handover identity: the same call from an ordinary token is sent under that token's own tenant", async () => {
    const scoped = link(false);
    await scoped.link.forward(snapshot(), handover);
    expect(scoped.simulators.requests.at(-1)?.tenant).toBe(workerTenant("tok_one", "lse_1"));

    const ordinary = link(false);
    const { scope: _scope, ...token } = handover;
    await ordinary.link.forward(snapshot(), token);

    expect(ordinary.simulators.requests.at(-1)?.tenant).toBe(workerTenant("tok_one", undefined));
  });
  it("sends nothing of a lease granted again to a call authenticated under the earlier grant, and offers it no device", async () => {
    const current = link(false);
    expect(await replied(await current.link.forward(snapshot(), handover))).toBeUndefined();
    expect(current.link.attachedLease(handover)).toMatchObject({ leaseId: "lse_1" });

    const earlier = link(false);
    const stale: Identity = {
      ...handover,
      scope: { grantedAt: 999, handoverId: "hov_1", leaseId: "lse_1" },
    };

    const message = await replied(await earlier.link.forward(snapshot(), stale));

    expect(message).toBe("lease ended by simlock; run disconnect, then open");
    expect(earlier.simulators.rpcRequests("agent_device.command")).toHaveLength(0);
    expect(earlier.link.attachedLease(stale)).toBeUndefined();
  });
  it("sends nothing of a lease its principal does not own, though the identity carries that lease's scope", async () => {
    const owned = link(false);
    const other: Identity = { ...handover, principal: "tok_two" };

    const message = await replied(await owned.link.forward(snapshot(), other));

    expect(message).toBe("lease ended by simlock; run disconnect, then open");
    expect(owned.simulators.rpcRequests("agent_device.command")).toHaveLength(0);
  });
});

const owner: Identity = {
  ambient: false,
  name: "owner",
  principal: "tok_one",
  role: "agent",
  via: "token",
};

describe("the routed link's memory of which daemon a lease uses", () => {
  it("forgets a phone lease only when the grant that ended is the one it remembered, so a late end of an earlier grant leaves a regranted lease's phone role", async () => {
    const phone = link(true, "lse_1");
    phone.phones.setUnavailable("phone daemon stopped");
    phone.link.adoptable(owner);

    phone.link.forget("lse_1", 999);
    const kept = await phone.link.status("lse_1", owner);

    expect(kept).toMatchObject({
      reason: "phone daemon: phone daemon stopped",
      state: "unavailable",
    });
    phone.link.forget("lse_1", 1_000);
    expect((await phone.link.status("lse_1", owner)).state).toBe("running");
  });
});
