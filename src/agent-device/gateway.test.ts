import { describe, expect, it, vi } from "vitest";

import type { WorkerView } from "../modules/index.js";
import { classifyError } from "../daemon/error-code.js";
import { moduleMountDeps } from "../http/module-mount.js";
import { fakeGatewayContext } from "../modules/testing.js";
import { agentDeviceModule } from "./definition.js";
import { AttachedMap } from "./front/attached-map.js";

const noWorker = "no worker connected to this gateway can serve agent-device";

function viewOf(overrides: Record<string, unknown> = {}): WorkerView {
  return {
    capabilities: [{ name: "agent-device", state: "available" }],
    catalog: [],
    catalogReadAt: 1_000,
    connection: "connected",
    drained: false,
    id: "w-1",
    label: "w1",
    lease: { maxTtlMs: 600_000 },
    ...overrides,
  } as unknown as WorkerView;
}

async function healthThroughGateway(served: readonly WorkerView[]) {
  const { ctx, relayed } = await fakeGatewayContext(
    "agent-device",
    agentDeviceModule.config.defaults,
    {
      relay: () => Response.json({ ok: true, service: "agent-device-proxy" }),
      serving: served,
    },
  );
  const loaded = await agentDeviceModule.loadGateway?.();
  const module = loaded?.createGateway(ctx);
  const handler = module?.mount?.(
    moduleMountDeps(() => Promise.reject(new Error("unused")), classifyError),
  );
  const answer = await handler?.(new Request("http://gateway.test/v1/agent-device/health"), {
    principal: "tok_one",
    role: "agent",
  });
  return { body: await answer?.text(), relayed };
}

describe("agent-device's gateway side", () => {
  it("a worker whose view has no lease.maxTtlMs is not served by agent-device's fleet port, while the same view with it is", async () => {
    const served = await healthThroughGateway([viewOf()]);
    expect(served.relayed.map((call) => call.workerId)).toEqual(["w-1"]);
    expect(served.body).toContain("agent-device-proxy");

    const unknown = await healthThroughGateway([viewOf({ lease: undefined })]);

    expect(unknown.relayed).toEqual([]);
    expect(unknown.body).toContain(noWorker);
  });

  it("a worker whose catalog is unread, and a drained one, are not relayed a bare health request, while the same worker read and not drained is", async () => {
    expect((await healthThroughGateway([viewOf()])).relayed).toHaveLength(1);

    const unread = await healthThroughGateway([viewOf({ catalogReadAt: undefined })]);
    const drained = await healthThroughGateway([viewOf({ drained: true })]);

    expect([unread.relayed, drained.relayed]).toEqual([[], []]);
    expect([unread.body, drained.body]).toEqual([
      expect.stringContaining(noWorker),
      expect.stringContaining(noWorker),
    ]);
  });

  it("forgets a handed-over lease's attached entry, by lease id and grant, when the index drops the lease", async () => {
    const forget = vi.spyOn(AttachedMap.prototype, "forget");
    try {
      const { ctx, removeLease } = await fakeGatewayContext(
        "agent-device",
        agentDeviceModule.config.defaults,
      );
      (await agentDeviceModule.loadGateway?.())?.createGateway(ctx);
      expect(forget).not.toHaveBeenCalled();

      removeLease({
        gatewayLeaseId: "lse_gw",
        grantedAt: 1_000,
        ownerId: "tok_one",
        requesterId: "coordinator",
        workerId: "w-1",
        workerLeaseId: "lse_w",
      });

      expect(forget).toHaveBeenCalledWith("lse_gw", 1_000);
    } finally {
      forget.mockRestore();
    }
  });
});
