import { describe, expect, it } from "vitest";
import { createAuth } from "../auth/index.js";
import { openMemoryStateDatabase } from "../auth/testing.js";
import { CryptoTokenSecrets } from "../ports/ids/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeKeySetFetcher } from "../ports/keys/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { indexLiveLeases } from "./live-leases.js";

describe("a gateway's live leases", () => {
  it("refuses a handover of a lease its index lacks and keeps the row inside the rebuild window, then deletes the row after it", async () => {
    const clock = new FakeClock(1_000);
    const auth = createAuth({
      clock,
      config: { enabled: true, host: "127.0.0.1", port: 4700 },
      database: (await openMemoryStateDatabase([])).database,
      dataDirectory: "/",
      filesystem: new MemoryFilesystem(),
      idGenerator: { generate: () => "1" },
      keySetFetcher: new FakeKeySetFetcher(),
      logger: new NoopLogger(),
      secrets: new CryptoTokenSecrets(),
    });
    const leases = new Map<string, { ownerId: string; grantedAt: number }>();
    await auth.bindLiveLeases(
      indexLiveLeases({ resolve: (id) => leases.get(id) }, clock, clock.now(), 60_000),
    );
    const made = await auth.handovers.create({ leaseId: "L1", grantedAt: 5, ownerId: "agent-1" });
    const request = () =>
      auth.authenticateRequest(new Headers({ authorization: `Bearer ${made.secret}` }));

    await expect(request()).rejects.toMatchObject({ status: 401, message: "Unknown bearer token" });
    await expect(auth.handovers.verify(made.secret)).resolves.toBeDefined();

    leases.set("L1", { ownerId: "agent-1", grantedAt: 5 });
    await expect(request()).resolves.toMatchObject({ via: "handover" });
    leases.delete("L1");
    clock.advance(60_000);
    await expect(request()).rejects.toMatchObject({ status: 401 });
    await expect(auth.handovers.verify(made.secret)).resolves.toBeUndefined();
  });
});
