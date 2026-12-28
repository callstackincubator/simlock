import type { DeviceRequest, DeviceSpec, Platform } from "../driver-api/index.js";
import type { LeaseGrant, LeaseRecord } from "../core/domain/index.js";
import type { WaitingRequest } from "./lease-request-book.js";
import type { LeaseReleaseReason } from "./lease-release-coordinator.js";
import type { LeaseRequestOptions } from "./wait-queue.js";

export type ClientReleaseReason = Exclude<LeaseReleaseReason, "device-lost">;

/** why: the ids a run release ended or cancelled: the leases, and the waiting requests it stopped. */
export interface RunRelease {
  readonly leaseIds: readonly string[];
  readonly requestIds: readonly string[];
}

/** why: ADR 0094 §2: the one way a call that acts on a leased device tells leasing so; nothing else keeps a lease from going idle. */
export interface LeaseUseState {
  readonly lastUsedAt?: number;
  readonly idleDeadline?: number;
  readonly inUse?: true;
}

/** why: what a lease record shows (ADR 0094 §4); `undefined` for a lease the worker holds no clock for. */
export interface LeaseUseReader {
  read(leaseId: string): LeaseUseState | undefined;
}

export interface LeaseUse {
  /** why: the call is over or instant: the idle clock restarts now. */
  touch(leaseId: string): void;
  /** why: a command that runs for a while: the lease is in use until the returned function is called. */
  hold(leaseId: string): () => void;
}

export interface LeaseCommands {
  readonly use: LeaseUse & LeaseUseReader;
  request(request: DeviceRequest, options: LeaseRequestOptions): Promise<LeaseGrant>;
  /** why: a read outside the decision lock: the handler skips its capability check when the request is a replay (ADR 0091 §3). */
  hasRequest(requesterId: string, idempotencyKey: string | undefined): boolean;
  release(leaseId: string, reason: ClientReleaseReason): Promise<void>;
  releaseAll(reason: ClientReleaseReason): Promise<readonly string[]>;
  releaseRun(runId: string, ownerId: string | undefined): Promise<RunRelease>;
  renew(leaseId: string, ttlMs?: number): Promise<LeaseRecord>;
}

export interface QueueControl {
  readonly queueDepth: number;
  readonly physicalQueueDepth: number;
  cancelPending(
    requesterId: string,
    platform?: Platform,
    ownerId?: string,
  ): Promise<"cancelled" | "not-found" | "not-cancellable">;
  pendingRequestOwner(requesterId: string, platform?: Platform): string | undefined;
  waitingRequests(): readonly WaitingRequest[];
}

export interface EndedLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly deviceId: string;
  readonly platform: Platform;
  // why: with the lease id it names the grant, so a file folder of an earlier lease with the same id is never touched.
  readonly grantedAt: number;
  readonly reason: "explicit" | "killed" | "expired" | "device-lost" | "idle";
}

export interface LeaseEndParticipant {
  leaseEnded(ended: EndedLease, signal: AbortSignal): Promise<void>;
}

export interface DeviceModeReader {
  servesDefaultMode(spec: DeviceSpec): boolean;
}
