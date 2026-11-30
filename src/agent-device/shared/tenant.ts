import { createHash } from "node:crypto";

// why: agent-device accepts a tenant of 1 to 128 letters, digits, dots, underscores and hyphens.
const MAX_TENANT_CHARS = 128;
const HASH_CHARS = 27;

// why: a character agent-device refuses (or a dot, the separator) becomes `_<hex>_`, so two names never share a tenant.
function tenantPart(value: string): string {
  return value.replace(/[^A-Za-z0-9-]/gu, (char) => `_${char.codePointAt(0)?.toString(16)}_`);
}

// why: a lease is named in the tenant by its id when that is 32 hex characters (an owner-made lease's agent-device id), else by a 32-hex hash of it, so the part has a fixed length with no separator: the folder agent-device names from a tenant and a session name (`<tenant>_<session>`) then reads one way, and two leases never share a folder.
function leasePart(leaseId: string): string {
  return /^[0-9a-f]{32}$/u.test(leaseId)
    ? leaseId
    : createHash("sha256").update(leaseId).digest("hex").slice(0, 32);
}

// why: cut to 128 characters with a hash of the whole name when longer, so every input gives a tenant agent-device accepts and distinct inputs stay distinct.
function boundedTenant(parts: readonly string[]): string {
  const tenant = parts.map(tenantPart).join(".");
  if (tenant.length <= MAX_TENANT_CHARS) return tenant;
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${tenant.slice(0, MAX_TENANT_CHARS - HASH_CHARS - 1)}.${hash.slice(0, HASH_CHARS)}`;
}

// why: a worker's call names the lease it belongs to, so each lease's sessions, uploads and artifacts are its own; a call with no lease keeps the principal's tenant.
export function workerTenant(principal: string, leaseId: string | undefined): string {
  return leaseId === undefined ? principal : boundedTenant([principal, leasePart(leaseId)]);
}

// why: `gw.<gateway instance id>.<principal>[.<lease id>]`; the worker takes it as it is.
export function relayTenant(
  instanceId: string,
  principal: string,
  leaseId: string | undefined,
): string {
  return boundedTenant(
    leaseId === undefined
      ? ["gw", instanceId, principal]
      : ["gw", instanceId, principal, leasePart(leaseId)],
  );
}
