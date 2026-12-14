// why: one table of lease calls and the fields simlock reads of each reply, run on the fake in the unit suite and on agent-device's own daemon in the slow lane, so the fake answers as agent-device does (I10).
import { readReply, replyData } from "./shared/rpc.js";

export interface LeaseCaseCall {
  readonly method: "allocate" | "heartbeat" | "release";
  readonly params: Record<string, unknown>;
  // why: agent-device reads the tenant of an RPC from its params, so a header alone changes nothing (X40); a case names each place.
  readonly tenantHeader?: string;
}

export interface LeaseReplyFacts {
  readonly lease?: string;
  readonly reused?: boolean;
  readonly released?: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface LeaseCase {
  readonly name: string;
  readonly steps: readonly { readonly call: LeaseCaseCall; readonly expect: LeaseReplyFacts }[];
}

const A = "a".repeat(32);
const B = "b".repeat(32);
// why: agent-device 0.22.0 refuses a lease call that names no session, and simlock's own calls always name one.
const scope = {
  clientId: "client-1",
  leaseProvider: "proxy",
  runId: "run-1",
  session: "lease",
} as const;
const key = "ios:mobile:no-such-device";

function allocate(
  leaseId: string,
  extra: Record<string, unknown> = {},
  tenantHeader?: string,
): LeaseCaseCall {
  return {
    method: "allocate",
    params: {
      ...scope,
      backend: "ios-instance",
      deviceKey: key,
      leaseId,
      platform: "ios",
      tenantId: "tenant-1",
      ttlMs: 60_000,
      ...extra,
    },
    ...(tenantHeader === undefined ? {} : { tenantHeader }),
  };
}

function release(leaseId: string, extra: Record<string, unknown> = {}): LeaseCaseCall {
  return {
    method: "release",
    params: { ...scope, deviceKey: key, leaseId, tenantId: "tenant-1", ...extra },
  };
}

const inUse = { code: "INVALID_ARGS", reason: "LEASE_ID_IN_USE" } as const;
const busy = { code: "DEVICE_IN_USE", reason: "DEVICE_LEASE_BUSY" } as const;

export const leaseCases: readonly LeaseCase[] = [
  { name: "a first allocate", steps: [{ call: allocate(A), expect: { lease: A } }] },
  {
    name: "the same id and scope again",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: allocate(A), expect: { lease: A, reused: true } },
    ],
  },
  {
    name: "a new id with the same scope",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: allocate(B), expect: busy },
    ],
  },
  {
    name: "a used id after a release",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: release(A), expect: { released: true } },
      { call: allocate(A), expect: inUse },
    ],
  },
  {
    name: "another client on the same device",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: allocate(B, { clientId: "client-2", runId: "run-2" }), expect: busy },
    ],
  },
  {
    name: "a release with the full scope, without the device key, and of an unknown id",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      {
        call: release(A, { deviceKey: undefined }),
        expect: { code: "UNAUTHORIZED", reason: "LEASE_SCOPE_REQUIRED" },
      },
      { call: release(B), expect: { released: false } },
      { call: release(A), expect: { released: true } },
    ],
  },
  {
    name: "a release naming no tenant and no run, and a release naming another tenant",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      {
        call: release(A, { runId: undefined, tenantId: undefined }),
        expect: { code: "UNAUTHORIZED", reason: "LEASE_SCOPE_REQUIRED" },
      },
      {
        call: release(A, { tenantId: "tenant-2" }),
        expect: { code: "UNAUTHORIZED", reason: "LEASE_SCOPE_MISMATCH" },
      },
      { call: release(A), expect: { released: true } },
    ],
  },
  {
    name: "a heartbeat of an unknown id",
    steps: [
      {
        call: { method: "heartbeat", params: { ...scope, leaseId: A, tenantId: "tenant-1" } },
        expect: { code: "UNAUTHORIZED", reason: "LEASE_NOT_FOUND" },
      },
    ],
  },
  {
    name: "a repeated allocate whose params name another tenant than the first, with the first's in the header",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: allocate(A, { tenantId: "tenant-2" }, "tenant-1"), expect: inUse },
    ],
  },
  {
    name: "a repeated allocate whose header names another tenant than the first, with the first's in the params",
    steps: [
      { call: allocate(A), expect: { lease: A } },
      { call: allocate(A, {}, "tenant-2"), expect: { lease: A, reused: true } },
    ],
  },
];

// why: the fields simlock reads of a reply: the lease it names, whether it was reused, whether a release released, and the error's code and reason.
export function leaseReplyFacts(text: string): LeaseReplyFacts {
  const reading = readReply(text);
  if (reading.kind === "error") {
    return {
      ...(reading.code === undefined ? {} : { code: reading.code }),
      ...(reading.reason === undefined ? {} : { reason: reading.reason }),
    };
  }
  if (reading.kind !== "success") return {};
  const data = replyData(reading.result);
  const lease = data?.["lease"];
  const named =
    typeof lease === "object" && lease !== null
      ? (lease as Record<string, unknown>)["leaseId"]
      : undefined;
  return {
    ...(typeof named === "string" ? { lease: named } : {}),
    ...(typeof data?.["reused"] === "boolean" && data["reused"] ? { reused: true } : {}),
    ...(typeof data?.["released"] === "boolean" ? { released: data["released"] } : {}),
  };
}
