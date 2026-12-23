import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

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

interface Recorded {
  readonly event: string;
  readonly payload: Record<string, unknown>;
}

const CREDENTIAL_EVENTS = ["token.created", "token.revoked", "lease.handover-created"];

function credentialEvents(events: readonly unknown[]): Recorded[] {
  return (events as Recorded[])
    .filter(({ event }) => CREDENTIAL_EVENTS.includes(event))
    .map(({ event, payload }) => ({ event, payload }));
}

describe("credential events", () => {
  it("a token made and revoked and a lease handed over are each in simlock events and GET /v1/events once after a daemon restart, and no secret is in the history's files", async () => {
    const daemon = await httpDaemon("worker");
    const { env } = daemon;
    await env.driverScript.set({
      ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] },
    });
    const viewer = await mint(env, "viewer", "dashboard");
    const agent = await mint(env, "agent");
    const lease = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--os",
      "18.4",
      "--detach",
    ]);
    expect(lease.code, lease.stderr).toBe(0);
    const leaseId = (lease.json as { lease: { id: string } }).lease.id;
    const handed = await env.cli(["lease", "handover", leaseId]);
    expect(handed.code, handed.stderr).toBe(0);
    const handover = handed.json as { secret: string; handover: { id: string } };
    for (const id of [agent.token.id, agent.token.id]) {
      expect((await env.cli(["token", "revoke", id])).code).toBe(0);
    }

    await env.restartDaemon();

    const requesterId = expect.stringMatching(/./);
    const expected = [
      {
        event: "token.created",
        payload: { tokenId: viewer.token.id, role: "viewer", label: "dashboard", requesterId },
      },
      {
        event: "token.created",
        payload: { tokenId: agent.token.id, role: "agent", requesterId },
      },
      {
        event: "lease.handover-created",
        payload: { leaseId, handoverId: handover.handover.id, requesterId },
      },
      {
        event: "token.revoked",
        payload: { tokenId: agent.token.id, role: "agent", requesterId },
      },
    ];
    expect(credentialEvents(await env.events())).toEqual(expected);
    const read = async () =>
      fetch(`${daemon.baseUrl}/v1/events?since=1h`, {
        headers: { authorization: `Bearer ${viewer.secret}` },
      });
    await waitFor(async () => (await read().catch(() => undefined))?.ok === true, {
      label: "HTTP listener accepting connections after the restart",
    });
    const { events } = (await (await read()).json()) as { events: unknown[] };
    expect(credentialEvents(events)).toEqual(expected);

    const files = (await readdir(env.home)).filter((name) => name.startsWith("history.db"));
    expect(files).toContain("history.db");
    for (const name of files) {
      const contents = await readFile(join(env.home, name), "latin1");
      for (const { secret } of [viewer, agent, handover]) {
        expect(contents, name).not.toContain(secret);
      }
    }
  });
});
