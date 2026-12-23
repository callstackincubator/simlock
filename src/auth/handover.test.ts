import { describe, expect, it, vi } from "vitest";

import { CryptoTokenSecrets } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeKeySetFetcher } from "../ports/keys/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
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
  return { auth, clock, database, leases };
}

const bearer = (secret: string) => new Headers({ authorization: `Bearer ${secret}` });

describe("the handover strategy", () => {
  it("identifies a handover credential while its lease is live and refuses it once the lease ended or was granted again", async () => {
    const { auth, leases } = await setup();
    leases.set("L1", { state: "live", ownerId: "agent-1", grantedAt: 500 });
    const { secret, record } = await auth.handovers.create({
      leaseId: "L1",
      grantedAt: 500,
      ownerId: "agent-1",
    });

    await expect(auth.authenticateRequest(bearer(secret))).resolves.toMatchObject({
      principal: "agent-1",
      role: "agent",
      via: "handover",
      scope: { leaseId: "L1", handoverId: record.id, grantedAt: 500 },
    });

    leases.set("L1", { state: "live", ownerId: "agent-1", grantedAt: 9_000 });
    await expect(auth.authenticateRequest(bearer(secret))).rejects.toMatchObject({
      status: 401,
      message: "Unknown bearer token",
    });
    // why: the regrant refusal deleted the first row, so the ended lease needs a row of its own.
    await expect(auth.handovers.verify(secret)).resolves.toBeUndefined();
    leases.set("L1", { state: "live", ownerId: "agent-1", grantedAt: 9_000 });
    const second = await auth.handovers.create({
      leaseId: "L1",
      grantedAt: 9_000,
      ownerId: "agent-1",
    });
    await expect(auth.authenticateRequest(bearer(second.secret))).resolves.toBeDefined();
    leases.set("L1", { state: "ended" });
    const refusal = await auth
      .authenticateRequest(bearer(second.secret))
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AuthError);
    expect(refusal).toMatchObject({ status: 401, message: "Unknown bearer token" });
    await expect(auth.handovers.verify(second.secret)).resolves.toBeUndefined();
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

  it("keeps the token when the removal of its handover rows fails, so a retry completes the revoke", async () => {
    const { auth, database, leases } = await setup();
    const owner = await auth.tokens.create("agent", "owner");
    leases.set("L1", { state: "live", ownerId: owner.record.id, grantedAt: 500 });
    const handover = await auth.handovers.create({
      leaseId: "L1",
      grantedAt: 500,
      ownerId: owner.record.id,
    });
    const prepare = database.prepare.bind(database);
    const failing = vi.spyOn(database, "prepare").mockImplementation((sql: string) => {
      if (!sql.includes("DELETE FROM lease_handovers")) return prepare(sql);
      throw new Error("disk full");
    });

    await expect(auth.tokens.revoke(owner.record.id)).rejects.toThrow("disk full");
    failing.mockRestore();
    await expect(auth.tokens.verify(owner.secret)).resolves.toBeDefined();

    await expect(auth.tokens.revoke(owner.record.id)).resolves.toEqual(owner.record);
    await expect(auth.tokens.verify(owner.secret)).resolves.toBeUndefined();
    await expect(auth.handovers.verify(handover.secret)).resolves.toBeUndefined();
  });

  it("sweeps at bind the rows whose lease is known ended, and keeps the rows of a live or a not yet known lease", async () => {
    const { auth } = await setup();
    const rows = new Map<string, string>();
    for (const leaseId of ["L1", "L2", "L3"]) {
      const made = await auth.handovers.create({ leaseId, grantedAt: 500, ownerId: "agent-1" });
      rows.set(leaseId, made.secret);
    }

    await auth.bindLiveLeases({
      liveLease: (id) =>
        id === "L1"
          ? { state: "live", ownerId: "agent-1", grantedAt: 500 }
          : id === "L2"
            ? { state: "ended" }
            : { state: "unknown" },
    });

    await expect(auth.handovers.verify(rows.get("L1") as string)).resolves.toBeDefined();
    await expect(auth.handovers.verify(rows.get("L2") as string)).resolves.toBeUndefined();
    await expect(auth.handovers.verify(rows.get("L3") as string)).resolves.toBeDefined();
  });
});
