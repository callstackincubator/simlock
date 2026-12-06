import { describe, expect, it, vi } from "vitest";

import type { UplinkTransportConnection } from "../ports/link/index.js";
import { WebSocketUplinkConnector } from "../ports/ws-uplink/index.js";
import {
  adminSession,
  advance,
  envelopeOf,
  fleetLeases,
  grantedOnGateway,
  heartbeat,
  hex,
  setUp,
  sleep,
  viewOf,
} from "./test-gateway.js";

const replyDelayMs = 50;

// why: the gateway bounds each call to a worker by 10 s of its clock, which in this rig is the fake one `advance` moves 10 s per 15 ms of real time; a worker that takes longer than that pause to answer, as on a loaded machine (#2143), is the only deterministic stand-in for that machine. Delaying every frame the worker writes is that worker.
describe("the agent-device gateway test rig", { timeout: 30_000 }, () => {
  it("when every frame a worker writes takes 50 ms of real time, `advance` over 121 s in 10 s steps keeps that worker connected, and a heartbeat for a lease `lease.release-all` ended answers `refused: lease <id> is not one of yours on this gateway`", async () => {
    let slow = false;
    const original = WebSocketUplinkConnector.prototype.connect;
    const connect = vi
      .spyOn(WebSocketUplinkConnector.prototype, "connect")
      .mockImplementation(async function (this: WebSocketUplinkConnector, options) {
        const connection: UplinkTransportConnection = await original.call(this, options);
        const write = connection.write.bind(connection);
        connection.write = async (contents) => {
          if (slow) await sleep(replyDelayMs);
          return write(contents);
        };
        return connection;
      });
    try {
      const rig = await setUp({ defaultTtlMs: 60_000, maxTtlMs: 120_000 });
      await grantedOnGateway(rig, 1, { ttlMs: 30_000 });
      await rig.gateway.dispatch("lease.release-all", {}, adminSession);
      await expect.poll(async () => (await fleetLeases(rig)).length).toBe(0);
      slow = true;

      await advance(rig, 121_000, 10_000);

      expect((await viewOf(rig, "w1"))?.connection).toBe("connected");
      const answer = await envelopeOf(await heartbeat(rig, 1));
      expect(answer.error?.message).toBe(
        `refused: lease ${hex(1)} is not one of yours on this gateway`,
      );
    } finally {
      connect.mockRestore();
    }
  });
});
