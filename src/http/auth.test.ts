import { Hono, type Context } from "hono";
import { describe, expect, it, vi } from "vitest";

import {
  type Auth,
  type AuthStrategyDefinition,
  createAuth,
  type StrategyAnswer,
} from "../auth/index.js";
import { tokensOwner } from "../auth/index.js";
import {
  createAuthWith,
  fakeAuth,
  openMemoryStateDatabase,
  tokenIdentity,
} from "../auth/testing.js";
import { CryptoTokenSecrets } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeKeySetFetcher } from "../ports/keys/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { type AuthEnv, requireAuth } from "./auth.js";
import { classifyError } from "../daemon/error-code.js";
import { errorResponse } from "./errors.js";

describe("requireAuth over src/auth", () => {
  async function authOptions() {
    const { database } = await openMemoryStateDatabase([tokensOwner]);
    return {
      database,
      config: { enabled: true, host: "127.0.0.1", port: 4700 },
      dataDirectory: "/home/agent/.simlock",
      filesystem: new MemoryFilesystem(),
      secrets: new CryptoTokenSecrets(),
      idGenerator: { generate: () => "id" },
      clock: new FakeClock(1_000),
      logger: new NoopLogger(),
      keySetFetcher: new FakeKeySetFetcher(),
    };
  }

  function refusing(answer: StrategyAnswer): AuthStrategyDefinition {
    return {
      name: "fake",
      enabled: () => true,
      create: () => ({ authenticate: async () => answer }),
    };
  }

  function appWithAuthFrom(auth: Auth) {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      (c as unknown as Context).set("classifyError", classifyError);
      await next();
    });
    app.onError((error, c) => errorResponse(c, error));
    app.get("/resource", requireAuth(auth), (c) => c.json({ ok: true }));
    return app;
  }

  it("answers an AuthError 401 as UNAUTHENTICATED with its message and details, and a 403 as FORBIDDEN", async () => {
    const rejected = await appWithAuthFrom(
      createAuthWith(
        [refusing({ kind: "rejected", message: "Token expired", details: { expiredAt: 5 } })],
        await authOptions(),
      ),
    ).request("/resource");
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Token expired", details: { expiredAt: 5 } },
    });

    const forbidden = await appWithAuthFrom(
      createAuthWith(
        [refusing({ kind: "forbidden", message: "No authority here" })],
        await authOptions(),
      ),
    ).request("/resource");
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: { code: "FORBIDDEN", message: "No authority here" },
    });
  });

  it("answers a token's 401 with only code and message", async () => {
    const response = await appWithAuthFrom(createAuth(await authOptions())).request("/resource", {
      headers: { authorization: "Bearer slk_unknown" },
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Unknown bearer token" },
    });
  });

  it("lets an error that is not an AuthError through as a 500, never a 401 or 403", async () => {
    const options = await authOptions();
    vi.spyOn(options.database, "prepare").mockImplementation(() => {
      throw new Error("database is locked");
    });

    const response = await appWithAuthFrom(createAuth(options)).request("/resource", {
      headers: { authorization: "Bearer slk_any" },
    });

    expect(response.status).toBe(500);
  });
});

describe("requireAuth's scope gate", () => {
  const scoped = {
    ...tokenIdentity("tok_owner"),
    via: "handover",
    scope: { leaseId: "L1", handoverId: "hov_1", grantedAt: 1 },
  };

  function appFor(identity: typeof scoped | ReturnType<typeof tokenIdentity>) {
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      (c as unknown as Context).set("classifyError", classifyError);
      await next();
    });
    app.onError((error, c) => errorResponse(c, error));
    app.all("*", requireAuth(fakeAuth(new Map([["slk_x", identity]]))), (c) =>
      c.json({ ok: true }),
    );
    return app;
  }
  // why: a standard `Request` normalizes dot segments before Hono sees the path, so the request keeps its `url` as written: only then does the gate's own refusal of a dot or an escaped percent segment show.
  const call = (app: ReturnType<typeof appFor>, method: string, path: string) => {
    const request = new Request("http://localhost/", {
      method,
      headers: { authorization: "Bearer slk_x" },
    });
    return app.fetch(
      new Proxy(request, {
        get: (target, key) =>
          key === "url" ? `http://localhost${path}` : Reflect.get(target, key, target),
      }),
    );
  };

  it("passes a handover identity on only to its own lease's paths and the shared ones, and refuses every other path, a dot segment, an escaped dot, slash or percent and a malformed escape included", async () => {
    const app = appFor(scoped);
    const passed = [
      ["GET", "/v1/leases"],
      ["GET", "/v1/leases/L1"],
      ["GET", "/v1/leases/L1/stream"],
      ["POST", "/v1/leases/L1/files/a.txt"],
      ["GET", "/v1/identity"],
      ["GET", "/v1/session"],
      ["POST", "/v1/agent-device/rpc"],
      ["GET", "/v1/agent-device/health"],
      ["GET", "/v1/agent-device/sessions/t%3As1/requests/r1/diagnostics"],
    ] as const;
    const refused = [
      ["GET", "/v1/leases/L2"],
      ["POST", "/v1/leases/L2/exec"],
      ["GET", "/v1/leases/L10"],
      ["GET", "/v1/leases/L1/../L2"],
      ["GET", "/v1/leases/L1/./x"],
      ["GET", "/v1/leases/L1/%252e/x"],
      ["GET", "/v1/leases/%4C2"],
      ["GET", "/v1/leases/L1/%2e%2e/L2"],
      ["GET", "/v1/leases/L1%2FL2"],
      ["GET", "/v1/agent-device/sessions/a%5Cb"],
      ["GET", "/v1/agent-device/sessions/%E0%A4%A"],
      ["GET", "/v1/agent-device/../leases/L2"],
      ["GET", "/v1/agent-device-x/rpc"],
      ["GET", "/v2/agent-device/rpc"],
      ["POST", "/v1/lease-requests"],
      ["GET", "/v1/tokens"],
      ["GET", "/v1/devices"],
      ["GET", "/v1/attached-phones"],
      ["PUT", "/v1/devices/dev_1/tags"],
      ["GET", "/v1/catalog"],
      ["GET", "/v1/status"],
    ] as const;

    for (const [method, path] of passed) {
      expect((await call(app, method, path)).status, path).toBe(200);
    }
    for (const [method, path] of refused) {
      const response = await call(app, method, path);
      expect(response.status, path).toBe(403);
      expect(await response.json(), path).toEqual({
        error: { code: "FORBIDDEN", message: "A handover credential reaches only lease L1" },
      });
    }
    expect((await call(appFor(tokenIdentity("tok_owner")), "GET", "/v1/leases/L2")).status).toBe(
      200,
    );
  });
});
