import { describe, expect, it } from "vitest";

import { waitFor, withHttpDaemon, type TestEnv } from "./helpers/index.js";

interface HttpDaemon {
  readonly env: TestEnv;
  readonly baseUrl: string;
}

async function httpDaemon(mode: "worker" | "gateway"): Promise<HttpDaemon> {
  const { env, port } = await withHttpDaemon((port) => {
    const http = { enabled: true, host: "127.0.0.1", port };
    return mode === "gateway"
      ? { agentId: "claude-1", configOverrides: { http }, driver: "none", role: "gateway" as const }
      : { agentId: "claude-1", configOverrides: { http } };
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(
    async () => {
      try {
        return (await fetch(`${baseUrl}/v1/healthz`)).ok;
      } catch {
        return false;
      }
    },
    { label: "HTTP listener accepting connections" },
  );
  return { baseUrl, env };
}

describe("identity.get", () => {
  it("simlock whoami prints the four labelled lines for the CLI's own session, and --json prints the same as one object, on a worker and on a gateway", async () => {
    for (const mode of ["worker", "gateway"] as const) {
      const { env } = await httpDaemon(mode);

      const text = await env.cli(["whoami"]);
      expect(text.code, `${mode}: ${text.stderr}`).toBe(0);
      expect(text.stdout.trimEnd().split("\n"), mode).toEqual([
        "Principal: claude-1",
        "Name:      claude-1",
        "Role:      admin",
        "Via:       socket",
      ]);

      const json = await env.cli(["whoami", "--json"]);
      expect(json.code, `${mode}: ${json.stderr}`).toBe(0);
      expect(json.json, mode).toEqual({
        name: "claude-1",
        principal: "claude-1",
        role: "admin",
        via: "socket",
      });
    }
  });
});
