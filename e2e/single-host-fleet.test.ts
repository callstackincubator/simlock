import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type TestEnv, waitFor, withDaemon, withHttpDaemon } from "./helpers/index.js";

async function instanceId(env: TestEnv): Promise<string> {
  const stored = JSON.parse(await readFile(join(env.home, "instance.json"), "utf8")) as {
    instanceId: string;
  };
  return stored.instanceId;
}

interface HttpHost {
  readonly env: TestEnv;
  readonly baseUrl: string;
  readonly operatorAuth: { readonly authorization: string };
  readonly agentAuth: { readonly authorization: string };
}

async function httpHost(): Promise<HttpHost> {
  const { env, port } = await withHttpDaemon((port) => ({
    configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
  }));
  const baseUrl = `http://127.0.0.1:${port}`;
  const bearer = async (role: string) => {
    const minted = await env.cli(["token", "create", "--role", role]);
    expect(minted.code).toBe(0);
    return { authorization: `Bearer ${(minted.json as { secret: string }).secret}` };
  };
  const operatorAuth = await bearer("operator");
  const agentAuth = await bearer("agent");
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
  return { agentAuth, baseUrl, env, operatorAuth };
}

describe("a single host as a fleet of one", () => {
  it("simlock worker list against a worker waits for the reading, then sees the worker line, its Load line and its Baselines line", async () => {
    const env = await withDaemon({ configOverrides: { gateway: { label: "mac-mini-1" } } });
    const id = await instanceId(env);

    await waitFor(
      async () => {
        const read = await env.cli(["worker", "list", "--json"]);
        const workers = (read.json as { workers?: { load?: unknown }[] }).workers;
        return workers?.[0]?.load !== undefined;
      },
      { label: "the worker's first load reading" },
    );
    const text = await env.cli(["worker", "list"]);
    const json = await env.cli(["worker", "list", "--json"]);

    expect(text.code).toBe(0);
    const lines = text.stdout.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(new RegExp(`^${id} \\(mac-mini-1\\): connected -- `));
    expect(lines[1]).toMatch(/^ {2}Load: .*memory .*read \d+s ago$/);
    expect(lines[2]).toBe("  Baselines: none");
    expect(json.code).toBe(0);
    expect(json.json).toMatchObject({
      workers: [{ connection: "connected", drained: false, id, label: "mac-mini-1" }],
    });
  });

  it("GET /v1/workers on a worker answers 200 with one worker for an operator token", async () => {
    const host = await httpHost();
    const id = await instanceId(host.env);
    const status = (await host.env.cli(["status", "--json"])).json as {
      capacity: unknown;
      host: unknown;
    };

    const response = await fetch(`${host.baseUrl}/v1/workers`, { headers: host.operatorAuth });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { workers: Record<string, unknown>[] };
    expect(body.workers).toHaveLength(1);
    expect(body.workers[0]).toMatchObject({
      capacity: status.capacity,
      connection: "connected",
      drained: false,
      host: status.host,
      id,
    });
  });
});
