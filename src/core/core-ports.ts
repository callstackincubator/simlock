import type { CapacityPlatform, RamBudget, RunningCapacity } from "./capacity/index.js";
import type { LearnedKindMatch, WarmPoolFigures } from "./warm-pool/index.js";
import type {
  Platform,
  VirtualSpec,
  PassthroughCommand,
  PassthroughContext,
  PhysicalDriverDevice,
  VirtualDriverDevice,
} from "../driver-api/index.js";
import type { PlatformCatalog } from "./driver-catalog.js";

export interface CapacityReader {
  readonly runningCapacity: RunningCapacity;
  deviceLimit(platform: CapacityPlatform): number;
  readonly ramBudget: RamBudget | undefined;
  atRamBudget(platform: CapacityPlatform): boolean;
}

/** why: ADR 0068 §2: what core reads of a worker's memory pressure step, so it never names host-load. */
export interface MemoryPressureReader {
  /** why: the step with when and why it began, and when the latest reading came; `undefined` while host load is off or before its first reading. */
  current():
    | {
        readonly step: "none" | "warming-paused" | "new-devices-paused";
        readonly since?: number;
        readonly cause?: {
          readonly trigger: "level" | "floor";
          readonly availablePercent: number;
          readonly level?: "normal" | "warn" | "critical";
          readonly floorPercent?: number;
        };
        readonly readingAt: number;
      }
    | undefined;
  /** why: calls the listener after each reading, once the step is updated; returns the way to stop. */
  onReading(listener: () => void): () => void;
}

export interface WarmPoolReader {
  figures(): WarmPoolFigures;
}

/** why: an operator's undo of a mistaken lease: forgets the learned kinds the match names, answering them. */
export interface WarmKindForgetter {
  forget(match: LearnedKindMatch): VirtualSpec[];
}

export interface LeaseExpirer {
  expire(leaseId: string): Promise<void>;
}

export interface CatalogReader {
  /** why: the running backends of a platform's driver in the operator's order; each one's id is a device tag (ADR 0102). */
  backends(platform: Platform): readonly string[];
  /** why: whether the platform's driver chooses among backends at all; one that does and runs none makes no virtual device. */
  hasBackends(platform: Platform): boolean;
  /** why: ADR 0131 §4: the backend a platform declares as its default, which answers where nothing names one; none for a platform whose driver has no backends. */
  defaultBackend(platform: Platform): string | undefined;
  backendTakesImageTags(platform: Platform, backend: string): boolean;
  listCatalog(
    platform?: Platform,
    options?: { readonly fresh?: boolean; readonly backend?: string },
  ): Promise<readonly PlatformCatalog[]>;
}

/**
 * why: Resolves `simlock <tool> <args>` into the scoped command its owning driver builds, for
 * the daemon request handler. Separate from `CatalogReader` because it answers about
 * tooling rather than about devices, and nothing on the lease path needs it.
 */
export interface PassthroughResolver {
  passthrough(
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand>;
}

export interface NukeExecutor {
  nuke(
    deleteDevices: boolean,
    platform?: Platform,
  ): Promise<{
    readonly releasedLeaseIds: readonly string[];
    readonly removedBaselines: readonly string[];
    readonly deletedSeeds: readonly string[];
  }>;
}
