import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { Logger } from "../../ports/logging/index.js";
import type { Identity } from "../../auth/index.js";
import { classifyError } from "../../daemon/error-code.js";
import { DispatchError } from "../../dispatch/index.js";
import { moduleMountDeps } from "../../http/module-mount.js";
import { dropAttachedWhenRefused, exchange, releaseSimlock, type FrontContext } from "./context.js";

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

const AGENT_DEVICE_ROOT = join(import.meta.dirname, "..");

function codeFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return codeFiles(path);
    const isTestFile =
      /\.test\.tsx?$/.test(entry.name) ||
      entry.name.startsWith("test-") ||
      entry.name === "testing.ts";
    return entry.name.endsWith(".ts") && !isTestFile ? [path] : [];
  });
}

describe("the front's reach into its host", () => {
  it("dispatches a release as the caller and reads a refusal's code through what the module host hands in, importing neither http nor the daemon", async () => {
    const importers = codeFiles(AGENT_DEVICE_ROOT).filter((path) =>
      /from "(\.\.\/)+(http|daemon)\//.test(readFileSync(path, "utf8")),
    );
    expect(importers.map((path) => path.slice(AGENT_DEVICE_ROOT.length))).toEqual([]);

    const dispatched: { operation: string; input: unknown; session: unknown }[] = [];
    let refusal: unknown;
    const dispatch = vi.fn((operation: string, input: unknown, session: unknown) => {
      dispatched.push({ input, operation, session });
      return refusal === undefined ? Promise.resolve({}) : Promise.reject(refusal);
    });
    const deps = moduleMountDeps(dispatch as never, classifyError);
    const sessionOf = vi.fn(deps.sessionOf);
    const context = {
      ...deps,
      logger: { warn: vi.fn() },
      sessionOf,
    } as unknown as FrontContext;
    const handedOver: Identity = {
      ambient: false,
      name: "agent one",
      principal: "tok_one",
      role: "agent",
      scope: { grantedAt: 5, handoverId: "hov_1", leaseId: "lse_1" },
      via: "handover",
    };

    expect(await releaseSimlock(context, handedOver, "lse_1")).toEqual({ kind: "released" });
    expect(sessionOf).toHaveBeenCalledWith(handedOver);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.operation).toBe("lease.release");
    expect(dispatched[0]?.input).toEqual({ leaseId: "lse_1" });
    expect(dispatched[0]?.session).toMatchObject({
      name: "agent one",
      principal: "tok_one",
      role: "agent",
      scope: { grantedAt: 5, handoverId: "hov_1", leaseId: "lse_1" },
      via: "handover",
    });

    const drop = vi.fn();
    const refusing = {
      ...context,
      attached: { drop },
      scoped: {},
    } as unknown as FrontContext;
    const outcomes = [
      { dropped: true, error: new DispatchError("UNKNOWN_LEASE", "gone"), kind: "unknown" },
      { dropped: false, error: new DispatchError("FORBIDDEN", "not yours"), kind: "forbidden" },
      { dropped: true, error: new DispatchError("UNAUTHENTICATED", "no token"), kind: "failed" },
      { dropped: false, error: new Error("disk on fire"), kind: "failed" },
    ] as const;
    expect(context.readError(new Error("disk on fire")).code).toBe("INTERNAL");
    for (const { dropped, error, kind } of outcomes) {
      refusal = error;
      const outcome = await releaseSimlock(context, handedOver, "lse_1");
      expect(outcome.kind, error.message).toBe(kind);
      expect(dropAttachedWhenRefused(refusing, handedOver, error), error.message).toBe(dropped);
    }
  });
});
