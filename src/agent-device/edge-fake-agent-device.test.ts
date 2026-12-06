import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";
import { FakeAgentDevice } from "./testing.js";
import { track } from "./test-edge.js";
import { scope, type Envelope, sleep, hex } from "./test-support.js";

describe("FakeAgentDevice as agent-device behaves", () => {
  const udid = "00000000-0000-0000-0000-000000000001";

  function call(
    fake: FakeAgentDevice,
    method: string,
    params: Record<string, unknown>,
    tenant: string | null = "tok_a",
  ): Promise<Response> {
    return fake.fetch(
      new Request(`${fake.baseUrl}/rpc`, {
        // why: `/rpc` reads the tenant from the params, where the proxy stamps it (X40).
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method,
          params: tenant === null ? params : { tenantId: tenant, ...params },
        }),
        headers: { authorization: `Bearer ${fake.token}`, "content-type": "application/json" },
        method: "POST",
      }),
    );
  }

  // why: a timer turn before each full collection lets the job that made a request's signal end, so nothing but the request keeps it.
  async function collectGarbage(): Promise<void> {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    for (let round = 0; round < 3; round += 1) {
      await sleep(10);
      gc();
    }
  }

  const allocation = (n: number, extra: Record<string, unknown> = {}) => ({
    ...scope,
    deviceKey: "key-1",
    leaseId: hex(n),
    platform: "ios",
    udid,
    ...extra,
  });

  it("refuses a release missing the tenant, the run ID, the lease provider, the client ID or the device key with LEASE_SCOPE_REQUIRED, and one with a different client ID with LEASE_SCOPE_MISMATCH, as agent-device does", async () => {
    const fake = new FakeAgentDevice();
    await call(fake, "agent_device.lease.allocate", allocation(1));
    const full = { ...allocation(1), tenantId: "tok_a" };
    delete (full as Record<string, unknown>)["platform"];
    delete (full as Record<string, unknown>)["udid"];

    const accepted = (await (
      await call(fake, "agent_device.lease.release", full)
    ).json()) as Envelope;
    expect(accepted.result).toMatchObject({ data: { released: true } });
    // why: agent-device never issues an id twice, so the lease the refusals run on has a new one.
    await call(fake, "agent_device.lease.allocate", allocation(2));
    full.leaseId = hex(2);

    const reasonOf = async (params: Record<string, unknown>, tenant: string | null = "tok_a") => {
      const answer = (await (
        await call(fake, "agent_device.lease.release", params, tenant)
      ).json()) as {
        readonly error?: { readonly data?: { readonly details?: { readonly reason?: string } } };
      };
      return answer.error?.data?.details?.reason;
    };
    const { tenantId: _tenantId, ...untenanted } = full;
    expect(await reasonOf(untenanted, null)).toBe("LEASE_SCOPE_REQUIRED");
    for (const missing of ["runId", "leaseProvider", "clientId", "deviceKey"]) {
      const partial = { ...full } as Record<string, unknown>;
      delete partial[missing];
      expect(await reasonOf(partial), missing).toBe("LEASE_SCOPE_REQUIRED");
    }
    expect(await reasonOf({ ...full, clientId: "client-2" })).toBe("LEASE_SCOPE_MISMATCH");
  });

  it("answers an allocate for a device a live lease holds with DEVICE_IN_USE, and a release of a lease with a held command only after the command is let go", async () => {
    const fake = new FakeAgentDevice();
    const codeOf = async (response: Response) =>
      ((await response.json()) as Envelope).error?.data?.code;
    // why: a retry of the same scope by the same client is answered with its lease; only another client meets DEVICE_IN_USE.
    const other = allocation(3, { clientId: "client-2" });
    expect(
      await codeOf(await call(fake, "agent_device.lease.allocate", allocation(1))),
    ).toBeUndefined();
    expect(
      await codeOf(
        await call(
          fake,
          "agent_device.lease.allocate",
          allocation(2, { deviceKey: "key-2", udid: "other-device" }),
        ),
      ),
    ).toBeUndefined();

    expect(await codeOf(await call(fake, "agent_device.lease.allocate", other))).toBe(
      "DEVICE_IN_USE",
    );

    fake.holdCommand();
    const running = track(
      call(fake, "agent_device.command", { command: "snapshot", meta: { leaseId: hex(1) } }),
    );
    await sleep(20);
    const full = { ...allocation(1), tenantId: "tok_a" };
    const releasing = track(call(fake, "agent_device.lease.release", full));
    await sleep(50);

    expect(releasing.done()).toBe(false);
    expect(await codeOf(await call(fake, "agent_device.lease.allocate", other))).toBe(
      "DEVICE_IN_USE",
    );
    fake.releaseCommand();
    await running.promise;
    expect(((await (await releasing.promise).json()) as Envelope).result).toMatchObject({
      data: { released: true },
    });
    expect(
      await codeOf(await call(fake, "agent_device.lease.allocate", allocation(3))),
    ).toBeUndefined();
  });
  it.each([
    {
      arm: (fake: FakeAgentDevice) => fake.scriptAllocates("hang"),
      method: "agent_device.lease.allocate",
    },
    {
      arm: (fake: FakeAgentDevice) => fake.hangNextRelease(),
      method: "agent_device.lease.release",
    },
  ])(
    "rejects a hung $method once its caller aborts, as a real fetch does, after a garbage collection while it hangs",
    async ({ arm, method }) => {
      const fake = new FakeAgentDevice();
      arm(fake);
      const caller = new AbortController();
      let outcome: string = "pending";
      // why: the test keeps no reference to the request, as the edge keeps none once it has handed the request to fetch.
      void fake
        .fetch(
          new Request(`${fake.baseUrl}/rpc`, {
            body: JSON.stringify({
              id: 1,
              jsonrpc: "2.0",
              method,
              params: { ...allocation(1), tenantId: "tok_a" },
            }),
            headers: { authorization: `Bearer ${fake.token}`, "content-type": "application/json" },
            method: "POST",
            signal: caller.signal,
          }),
        )
        .then(
          () => {
            outcome = "answered";
          },
          (error: unknown) => {
            outcome = `rejected: ${(error as Error).message}`;
          },
        );
      // why: a hung request is one that has not answered after real time has passed; no event marks it.
      await sleep(20);
      expect(outcome).toBe("pending");

      await collectGarbage();
      caller.abort();

      await vi.waitFor(() => expect(outcome).toBe("rejected: aborted"));
    },
  );
});
