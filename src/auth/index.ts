import { join } from "node:path";

import type { Clock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { IdGenerator, TokenSecrets } from "../ports/ids/index.js";
import type { SqliteDatabase } from "../ports/storage/index.js";
import type { KeySetFetcher } from "../ports/keys/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { Role } from "../contract/index.js";
import type { Identity } from "./identity.js";
import { AuthError, type AuthConfig, type AuthStrategyDefinition } from "./strategy.js";
import { authStrategies } from "./strategies/index.js";
import { UNBOUND_LIVE_LEASES, type LiveLeases } from "./live-leases.js";
import { AdminSecretManager } from "./admin-secret.js";
import { AdminAuthenticationFailedError } from "./hello.js";
import { HandoverStore, handoversOwner, type HandoverOperations } from "./handover-store.js";
import { TokenStore, tokensOwner } from "./token-store.js";
import { isExpired, type TokenOperations } from "./tokens.js";

export { AuthError } from "./strategy.js";
export type { AuthConfig, AuthStrategyDefinition, StrategyAnswer } from "./strategy.js";
export type { Identity } from "./identity.js";
export type { TokenOperations, TokenRole } from "./tokens.js";
export type { LiveLease, LiveLeases } from "./live-leases.js";
export type { HandoverOperations, HandoverRecord } from "./handover-store.js";
export { authStrategies, handoversOwner, tokensOwner };
export { AdminAuthenticationFailedError, resolveAgentRole } from "./hello.js";
export type { SessionRoleResolver } from "./hello.js";

export interface AuthOptions {
  readonly config: AuthConfig;
  readonly dataDirectory: string;
  readonly filesystem: Filesystem;
  readonly database: SqliteDatabase;
  readonly secrets: TokenSecrets;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly keySetFetcher: KeySetFetcher;
}

export type UplinkAnswer =
  | "unauthenticated"
  | "forbidden"
  | "worker-mismatch"
  | { readonly outcome: "accept"; readonly tokenId: string };

export interface Auth {
  readonly signInUrl?: string;
  authenticateRequest(headers: Headers): Promise<Identity>;
  resolveHelloRole(hello: {
    readonly principal?: string;
    readonly credential?: string;
  }): Promise<Role>;
  authenticateUplink(
    credential: string | undefined,
    claimedWorkerId: string | undefined,
  ): Promise<UplinkAnswer>;
  readonly tokens: TokenOperations;
  readonly handovers: HandoverOperations;
  // why: the daemon binds its registry or lease index once it exists, after auth is built before the mode branch.
  bindLiveLeases(liveLeases: LiveLeases): Promise<void>;
  readonly adminSecret: { persist(): Promise<void>; remove(): Promise<void> };
}

export function createAuthFrom(
  definitions: readonly AuthStrategyDefinition[],
  options: AuthOptions,
): Auth {
  const store = new TokenStore({
    clock: options.clock,
    database: options.database,
    idGenerator: options.idGenerator,
    secrets: options.secrets,
  });
  const handovers = new HandoverStore({
    clock: options.clock,
    database: options.database,
    idGenerator: options.idGenerator,
    secrets: options.secrets,
  });
  const adminSecret = new AdminSecretManager({
    filesystem: options.filesystem,
    secrets: options.secrets,
    path: join(options.dataDirectory, "admin.token"),
  });
  let liveLeases: LiveLeases = UNBOUND_LIVE_LEASES;
  const strategies = definitions
    .filter((definition) => definition.enabled(options.config))
    .map((definition) =>
      definition.create({
        config: options.config,
        tokens: { verify: (secret) => store.verify(secret), byId: (id) => store.byId(id) },
        handovers,
        liveLeases: { liveLease: (leaseId) => liveLeases.liveLease(leaseId) },
        clock: options.clock,
        logger: options.logger,
        keySetFetcher: options.keySetFetcher,
      }),
    );

  const signInUrl = strategies.find((strategy) => strategy.signInUrl !== undefined)?.signInUrl;
  return {
    ...(signInUrl === undefined ? {} : { signInUrl }),
    authenticateRequest: async (headers) => {
      let sawCredential = false;
      for (const strategy of strategies) {
        const answer = await strategy.authenticate({ headers });
        if (answer.kind === "identified") return answer.identity;
        if (answer.kind === "rejected") throw new AuthError(401, answer.message, answer.details);
        if (answer.kind === "forbidden") throw new AuthError(403, answer.message);
        sawCredential ||= answer.sawCredential;
      }
      throw new AuthError(401, sawCredential ? "Unknown bearer token" : "Missing bearer token");
    },
    resolveHelloRole: async (hello) => {
      if (hello.credential === undefined) return "agent";
      const record = await store.verify(hello.credential);
      if (record !== undefined && !isExpired(record, options.clock.now())) {
        if (record.role === "operator") return "admin";
        if (record.role === "viewer") return "viewer";
      }
      if (adminSecret.verify(hello.credential)) return "admin";
      throw new AdminAuthenticationFailedError();
    },
    authenticateUplink: async (credential, claimedWorkerId) => {
      if (credential === undefined) return "unauthenticated";
      const record = await store.verify(credential);
      if (record === undefined) return "unauthenticated";
      if (record.role !== "worker") return "forbidden";
      if (claimedWorkerId === undefined || !WORKER_ID_PATTERN.test(claimedWorkerId)) {
        return "worker-mismatch";
      }
      const pinned =
        record.workerId === undefined
          ? await store.pinWorker(record.id, claimedWorkerId)
          : record.workerId === claimedWorkerId;
      return pinned ? { outcome: "accept", tokenId: record.id } : "worker-mismatch";
    },
    tokens: {
      create: (role, label, expiresInMs) => store.create(role, label, expiresInMs),
      list: () => store.list(),
      // why: a handover dies with its owner's token, so its rows go with the revoke on both roles; the rows go first so a failed removal leaves the token for a retry.
      revoke: async (id) => {
        await handovers.removeForOwner(id);
        return store.revoke(id);
      },
      verify: (secret) => store.verify(secret),
    },
    handovers: {
      create: (lease) => handovers.create(lease),
      verify: (secret) => handovers.verify(secret),
      list: () => handovers.list(),
      remove: (id) => handovers.remove(id),
      removeForOwner: (ownerId) => handovers.removeForOwner(ownerId),
    },
    // why: the first bind is the daemon's start, so rows of a lease the daemon knows ended go now; an `unknown` lease keeps its row.
    bindLiveLeases: async (bound) => {
      liveLeases = bound;
      for (const row of await handovers.list()) {
        if (bound.liveLease(row.leaseId).state === "ended") await handovers.remove(row.id);
      }
    },
    adminSecret: {
      persist: () => adminSecret.persist(),
      remove: () => adminSecret.remove(),
    },
  };
}

// why: the id becomes a path segment and a history key; "*" is the fleet key and ".." escapes the
// worker routes, so only this alphabet joins. Real ids are UUIDs.
const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function createAuth(options: AuthOptions): Auth {
  return createAuthFrom(authStrategies, options);
}
