import { describe, expect, it } from "vitest";

import { leaseCases, leaseReplyFacts, type LeaseCaseCall } from "./lease-cases.js";
import { FakeAgentDevice } from "./testing.js";

function send(fake: FakeAgentDevice, call: LeaseCaseCall): Promise<Response> {
  return fake.fetch(
    new Request(`${fake.baseUrl}/rpc`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: `agent_device.lease.${call.method}`,
        params: call.params,
      }),
      headers: {
        authorization: `Bearer ${fake.token}`,
        "content-type": "application/json",
        ...(call.tenantHeader === undefined ? {} : { "x-agent-device-tenant": call.tenantHeader }),
      },
      method: "POST",
    }),
  );
}

// why: the table is the one place the fake is held to what the agent-device daemon answers (I10), and the same table runs on the daemon in the slow lane; no call through the front shows a case such as a reused id.
describe("the fake agent-device answers the lease calls as the agent-device daemon does", () => {
  it.each(leaseCases)("$name", async ({ steps }) => {
    const fake = new FakeAgentDevice();
    fake.enforceIssuedIds();
    for (const { call, expect: expected } of steps) {
      const answer = await send(fake, call);
      expect(leaseReplyFacts(await answer.text())).toEqual(expected);
    }
  });
});
