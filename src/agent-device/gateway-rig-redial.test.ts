import { describe, expect, it, vi } from "vitest";

import { UplinkError } from "../ports/link/index.js";
import { WebSocketUplinkConnector } from "../ports/ws-uplink/index.js";
import { setUp, viewOf } from "./test-gateway.js";

// why: a worker redials its gateway on the daemon's clock, which in this rig is a fake one; a first dial that fails, as a handshake on a loaded runner can, must still end with the worker joined, or every test that sets the rig up fails before it starts (#2097). Failing the connector's first dial is the only deterministic stand-in for that runner.
describe("the agent-device gateway test rig", { timeout: 30_000 }, () => {
  it("answers setUp with every worker connected and read when a worker's first uplink dial fails", async () => {
    const connect = vi.spyOn(WebSocketUplinkConnector.prototype, "connect");
    connect.mockRejectedValueOnce(new UplinkError("unknown", "Opening handshake has timed out"));
    try {
      const rig = await setUp({ workers: [{ label: "w1" }, { label: "w2" }] });

      for (const label of ["w1", "w2"]) {
        const view = await viewOf(rig, label);
        expect(view?.connection).toBe("connected");
        expect(view?.catalogReadAt).toBeDefined();
      }
      // why: two first dials, one of them refused, and one redial.
      expect(connect).toHaveBeenCalledTimes(3);
    } finally {
      connect.mockRestore();
    }
  });
});
