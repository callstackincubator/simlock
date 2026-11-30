import { describe, expect, it } from "vitest";

import type { Logger } from "../../ports/index.js";
import type { Identity } from "../../auth/index.js";
import { tokenIdentity } from "../../auth/testing.js";
import { DispatchError } from "../../daemon/dispatch.js";
import { FakeClock } from "../../ports/index.js";
import { exchange, listLeases, type FrontContext } from "./context.js";

function rig(reply: () => Promise<Response>) {
  const warnings: { message: string; fields: unknown }[] = [];
  const logger = {
    warn: (message: string, fields: unknown) => warnings.push({ message, fields }),
  } as unknown as Logger;
  const context = { link: { forward: reply }, logger } as unknown as FrontContext;
  return { context, warnings };
}

const request = new Request("http://127.0.0.1/rpc", { method: "POST" });
const identity = {} as Identity;

describe("exchange", () => {
  it("a reply that is not JSON-RPC is logged with its status and the start of its body", async () => {
    const { context, warnings } = rig(() =>
      Promise.resolve(new Response(`bad gateway ${"x".repeat(900)}`, { status: 200 })),
    );

    const result = await exchange(context, request, identity, "allocate");

    expect(result.reading.kind).toBe("unusable");
    expect(warnings).toHaveLength(1);
    const fields = warnings[0]?.fields as { body: string; status: number };
    expect(fields.status).toBe(200);
    expect(fields.body.startsWith("bad gateway xxx")).toBe(true);
    expect(fields.body.length).toBe(500);
  });
});

// why: the answer a handover credential's list gets once its lease ended is an ordering the HTTP surface cannot force, since the credential is refused before the front runs.
describe("listLeases", () => {
  const listing = (error: unknown) =>
    ({
      clock: new FakeClock(1_000),
      dispatch: () => Promise.reject(error),
    }) as unknown as FrontContext;
  const owner = tokenIdentity("tok_a");
  const scoped = {
    ...owner,
    scope: { grantedAt: 1, handoverId: "h", leaseId: "lse_1" },
    via: "handover",
  } as Identity;

  it("lists nothing for a handover credential whose lease ended, and fails for the owner's token or any other error", async () => {
    const refused = new DispatchError("UNAUTHENTICATED", "Unknown bearer token");

    await expect(listLeases(listing(refused), scoped)).resolves.toEqual([]);
    await expect(listLeases(listing(refused), owner)).rejects.toBe(refused);
    const down = new DispatchError("INTERNAL", "down");
    await expect(listLeases(listing(down), scoped)).rejects.toBe(down);
  });
});
