import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { FakeSimlockClient, sampleGrant } from "./test-support.js";
import { call, connectedServer, text } from "./test-server.js";

describe("MCP lease_simulator: needs", () => {
  it("an MCP client's needs is listed in the tool's schema and description and reaches the lease request", async () => {
    const client = new FakeSimlockClient();
    client.requestLeaseImpl = () => Promise.resolve(sampleGrant());
    const { mcpClient, close } = await connectedServer(client);
    try {
      const tools = await mcpClient.request({ method: "tools/list" }, ListToolsResultSchema);
      const tool = tools.tools.find((entry) => entry.name === "lease_simulator");
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain("needs");
      expect(tool?.description).toContain("`needs`");

      const lease = await call(mcpClient, "lease_simulator", {
        model: "iPhone 17 Pro",
        needs: ["push", "contacts"],
        platform: "ios",
      });
      expect(lease.isError).not.toBe(true);
      expect(client.calls.find((entry) => entry.method === "requestLease")?.input).toMatchObject({
        needs: ["push", "contacts"],
      });
    } finally {
      await close();
    }
  });

  it("an MCP client's needs that is no list is refused by the SDK before any lease is asked", async () => {
    const client = new FakeSimlockClient();
    client.requestLeaseImpl = () => Promise.resolve(sampleGrant());
    const { mcpClient, close } = await connectedServer(client);
    try {
      const refused = await call(mcpClient, "lease_simulator", {
        model: "iPhone 17 Pro",
        needs: "push",
        platform: "ios",
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("Invalid arguments for tool lease_simulator");
      expect(client.calls.filter((entry) => entry.method === "requestLease")).toHaveLength(0);
    } finally {
      await close();
    }
  });
});
