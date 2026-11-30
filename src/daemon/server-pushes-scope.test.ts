import { describe, expect, it } from "vitest";
import { EventBus } from "../bus/index.js";
import type { IpcConnection } from "../ports/index.js";
import { FakeClock, NoopLogger } from "../ports/index.js";
import type { Connection } from "./server-connection.js";
import { ConnectionPushes } from "./server-pushes.js";

function recorder(): IpcConnection & { readonly pushes: string[] } {
  const pushes: string[] = [];
  return {
    closed: false,
    pushes,
    write: (contents: string) => {
      for (const line of contents.split("\n")) {
        if (line.trim() !== "") pushes.push((JSON.parse(line) as { push: string }).push);
      }
      return Promise.resolve();
    },
  } as unknown as IpcConnection & { readonly pushes: string[] };
}

function connection(scope?: { leaseId: string; grantedAt: number }) {
  const socket = recorder();
  const value = {
    principal: "owner",
    selfInitiatedReleases: new Set<string>(),
    session:
      scope === undefined
        ? undefined
        : {
            close: () => undefined,
            name: "n",
            scope: { ...scope, handoverId: "h" },
            via: "handover",
          },
    socket,
  } as unknown as Connection;
  return { socket, value };
}

describe("ConnectionPushes to a handover session (ADR 0098 §3)", () => {
  it.each([
    ["another lease", "lease-2", 100],
    ["a later lease with the same id", "lease-1", 200],
    ["a fact without a grant time", "lease-1", undefined],
  ])(
    "sends a handover session of lease-1 granted at 100 no lease-lost, device-unhealthy or device-recovered of %s",
    async (_name, leaseId, grantedAt) => {
      const scoped = connection({ grantedAt: 100, leaseId: "lease-1" });
      const owner = connection();
      const pushes = new ConnectionPushes({
        connections: new Set([scoped.value, owner.value]),
        eventBus: new EventBus(new FakeClock(0)),
        logger: new NoopLogger(),
      });

      pushes.notifyLeaseLost(leaseId, "d", "expired", "owner", grantedAt);
      pushes.notifyDeviceUnhealthy(leaseId, "d", "owner", grantedAt);
      pushes.notifyDeviceRecovered(leaseId, "d", 1, "owner", grantedAt);
      await new Promise((resolve) => setImmediate(resolve));

      expect(owner.socket.pushes).toEqual(["lease-lost", "device-unhealthy", "device-recovered"]);
      expect(scoped.socket.pushes).toEqual([]);
    },
  );

  it("sends the session the pushes of its own lease at its own grant time", async () => {
    const scoped = connection({ grantedAt: 100, leaseId: "lease-1" });
    const pushes = new ConnectionPushes({
      connections: new Set([scoped.value]),
      eventBus: new EventBus(new FakeClock(0)),
      logger: new NoopLogger(),
    });

    pushes.notifyLeaseLost("lease-1", "d", "expired", "owner", 100);
    pushes.notifyDeviceUnhealthy("lease-1", "d", "owner", 100);
    pushes.notifyDeviceRecovered("lease-1", "d", 1, "owner", 100);
    await new Promise((resolve) => setImmediate(resolve));

    expect(scoped.socket.pushes).toEqual(["lease-lost", "device-unhealthy", "device-recovered"]);
  });
});
