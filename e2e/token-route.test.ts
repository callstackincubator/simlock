import { describe, expect, it } from "vitest";

import { waitFor, withHttpDaemon, type TestEnv } from "./helpers/index.js";

/**
 * why: `GET /v1/tokens` answers `token.list` over HTTP, so the console can name a lease's holder by
 * its token's label. A real daemon and a real `state.db`, so what is proven is what reaches
 * the wire, not what a handler returns before the contract's output schema has had its say.
 */

interface TokenRecord {
  readonly id: string;
  readonly role: string;
  readonly label?: string;
  readonly createdAt: number;
}

interface Minted {
  readonly secret: string;
  readonly token: TokenRecord;
}

interface HttpDaemon {
  readonly env: TestEnv;
  readonly baseUrl: string;
}

async function httpDaemon(mode: "worker" | "gateway"): Promise<HttpDaemon> {
  const { env, port } = await withHttpDaemon((port) => {
    const http = { enabled: true, host: "127.0.0.1", port };
    return mode === "gateway"
      ? { configOverrides: { http }, driver: "none", role: "gateway" as const }
      : { configOverrides: { http } };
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

async function mint(env: TestEnv, role: string, label?: string): Promise<Minted> {
  const minted = await env.cli([
    "token",
    "create",
    "--role",
    role,
    ...(label === undefined ? [] : ["--label", label]),
  ]);
  expect(minted.code, minted.stderr).toBe(0);
  return minted.json as Minted;
}

function getTokens(daemon: HttpDaemon, secret: string): Promise<Response> {
  return fetch(`${daemon.baseUrl}/v1/tokens`, { headers: { authorization: `Bearer ${secret}` } });
}

describe("GET /v1/tokens", () => {
  it("GET /v1/tokens answers every token's id, role, label and createdAt for an operator", async () => {
    const daemon = await httpDaemon("worker");
    const operator = await mint(daemon.env, "operator", "console");
    const agent = await mint(daemon.env, "agent", "ci-runner-3");
    const unlabelled = await mint(daemon.env, "agent");
    const worker = await mint(daemon.env, "worker", "join");

    const response = await getTokens(daemon, operator.secret);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { tokens: TokenRecord[] };
    expect(body.tokens).toHaveLength(4);
    expect(body.tokens).toEqual(
      expect.arrayContaining([operator.token, agent.token, unlabelled.token, worker.token]),
    );
    expect(agent.token).toEqual({
      createdAt: expect.any(Number),
      id: expect.stringMatching(/^tok_/),
      label: "ci-runner-3",
      role: "agent",
    });
    expect(unlabelled.token).not.toHaveProperty("label");
  });
});
