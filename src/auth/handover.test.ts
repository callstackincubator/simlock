import { describe, expect, it } from "vitest";

import {
  CryptoTokenSecrets,
  FakeClock,
  FakeKeySetFetcher,
  MemoryFilesystem,
  NoopLogger,
} from "../ports/index.js";
import { AuthError, createAuth, handoversOwner, tokensOwner, type LiveLease } from "./index.js";
import { openMemoryStateDatabase } from "./testing.js";

async function setup() {
  const { database } = await openMemoryStateDatabase([tokensOwner, handoversOwner]);
  const clock = new FakeClock(1_000);
  let ids = 0;
  const auth = createAuth({
    clock,
    config: { enabled: true, host: "127.0.0.1", port: 4700 },
    database,
    dataDirectory: "/",
    filesystem: new MemoryFilesystem(),
    idGenerator: { generate: () => `${(ids += 1)}` },
    keySetFetcher: new FakeKeySetFetcher(),
    logger: new NoopLogger(),
    secrets: new CryptoTokenSecrets(),
  });
  const leases = new Map<string, LiveLease>();
  auth.bindLiveLeases({ liveLease: (id) => leases.get(id) ?? { state: "unknown" } });
  return { auth, clock, leases };
}

const bearer = (secret: string) => new Headers({ authorization: `Bearer ${secret}` });

describe("the handover strategy", () => {
  it("identifies a handover credential while its lease is live and refuses it once the lease ended or was granted again", async () => {
    const { auth, leases } = await setup();
    leases.set("L1", { state: "live", ownerId: "tok_owner", grantedAt: 500 });
    const { secret, record } = await auth.handovers.create({
      leaseId: "L1",
      grantedAt: 500,
      ownerId: "tok_owner",
    });

    await expect(auth.authenticateRequest(bearer(secret))).resolves.toMatchObject({
      principal: "tok_owner",
      role: "agent",
      via: "handover",
      scope: { leaseId: "L1", handoverId: record.id },
    });

    leases.set("L1", { state: "live", ownerId: "tok_owner", grantedAt: 9_000 });
    await expect(auth.authenticateRequest(bearer(secret))).rejects.toMatchObject({
      status: 401,
      message: "Unknown bearer token",
    });
    leases.set("L1", { state: "ended" });
    const refusal = await auth.authenticateRequest(bearer(secret)).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AuthError);
    expect(refusal).toMatchObject({ status: 401, message: "Unknown bearer token" });
  });
});
