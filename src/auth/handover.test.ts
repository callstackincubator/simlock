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

  it("dies with its owner's token: expiry shows through, an expired or revoked token ends it and the revoke deletes its rows", async () => {
    const { auth, clock, leases } = await setup();
    const expiring = await auth.tokens.create("agent", "expiring", 60_000);
    const lasting = await auth.tokens.create("agent", "lasting");
    const handover = async (leaseId: string, ownerId: string) => {
      leases.set(leaseId, { state: "live", ownerId, grantedAt: 500 });
      return auth.handovers.create({ leaseId, grantedAt: 500, ownerId });
    };
    const ofExpiring = await handover("L1", expiring.record.id);
    const ofLasting = await handover("L2", lasting.record.id);
    const ofLocal = await handover("L3", "local-agent");

    await expect(auth.authenticateRequest(bearer(ofExpiring.secret))).resolves.toMatchObject({
      principal: expiring.record.id,
      expiresAt: expiring.record.expiresAt,
    });
    const lastingIdentity = await auth.authenticateRequest(bearer(ofLasting.secret));
    expect(lastingIdentity.expiresAt).toBeUndefined();
    await expect(auth.authenticateRequest(bearer(ofLocal.secret))).resolves.toMatchObject({
      principal: "local-agent",
    });

    clock.advance(60_000);
    await expect(auth.authenticateRequest(bearer(ofExpiring.secret))).rejects.toMatchObject({
      status: 401,
      message: "Unknown bearer token",
    });
    await expect(auth.authenticateRequest(bearer(ofLasting.secret))).resolves.toBeDefined();

    await auth.tokens.revoke(lasting.record.id);

    await expect(auth.authenticateRequest(bearer(ofLasting.secret))).rejects.toMatchObject({
      status: 401,
      message: "Unknown bearer token",
    });
    await expect(auth.handovers.verify(ofLasting.secret)).resolves.toBeUndefined();
    await expect(auth.handovers.verify(ofLocal.secret)).resolves.toBeDefined();
  });
});
