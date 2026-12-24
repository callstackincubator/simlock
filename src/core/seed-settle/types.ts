import type { EventBus } from "../../bus/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { CapacityCoordinator } from "../capacity/index.js";
import type { ComponentInstaller } from "../component-installer.js";
import type { MemoryPressureReader } from "../core-ports.js";
import type { Platform, VirtualDevice, VirtualSpec, Driver } from "../../driver-api/index.js";
import type { LeaseRequestRecord, SerializedDecision } from "../domain/index.js";

/** why: the verbs of a driver the settler calls; a driver without `settleSeed` is never listed. */
export type SettlerDriver = Pick<
  Driver,
  | "platform"
  | "defaultBackend"
  | "listSources"
  | "settleSeed"
  | "ensureSeed"
  | "settlesSeedsEarly"
  | "needsSeedMake"
  | "defaultSeedImageTag"
>;

export interface SeedSettlerOptions {
  readonly drivers: readonly SettlerDriver[];
  readonly eventBus: Pick<EventBus, "emit">;
  readonly capacity: Pick<CapacityCoordinator, "tryReserveProvisioning" | "onBootActivity">;
  readonly decisions: Pick<SerializedDecision, "run">;
  readonly registry: {
    readonly snapshot: { readonly virtualDevices: readonly VirtualDevice[] };
    leaseRequests(): readonly Pick<LeaseRequestRecord, "state" | "request">[];
    onCommit(listener: () => void): void;
  };
  readonly components: Pick<ComponentInstaller, "claimProvision">;
  readonly memoryPressure: MemoryPressureReader;
  readonly filesystem: Pick<Filesystem, "diskFree">;
  /** why: the reaper's disk path, so both read the same disk. */
  readonly diskPath?: string;
  readonly diskPressure: { readonly freeBytesThreshold: number };
  readonly clock: Clock;
  /** why: a settle's end frees the slot it held; the leasing queue is woken so a request that waited for it plans again. */
  readonly notifyAvailability: () => void;
  readonly logger?: Logger;
}

export type SeedSettleProgress =
  | { readonly stage: "making" }
  | {
      readonly stage: "waiting";
      readonly reason: "settle-running" | "memory-pressure" | "disk-pressure" | "capacity";
    }
  | { readonly stage: "settling"; readonly imageTag?: string };

export interface SeedSettleResult {
  readonly sourceId: string;
  readonly sizeBytes?: number;
  readonly imageTag?: string;
  readonly outcome: "settled" | "already-settled";
  readonly settledAfterMs?: number;
}

export interface SeedSettler {
  start(): void;
  /** why: starts no settle from now on and refuses new operator calls; the running settle goes on until `stop`. */
  beginStop(): void;
  stop(): Promise<void>;
  /** why: nuke runs inside it: a running settle of `platform` (any, when undefined) is aborted and awaited first, one of another platform goes on, and none starts until `work` ends. */
  holdWhile<Result>(work: () => Promise<Result>, platform?: Platform): Promise<Result>;
  /** why: ADR 0123: a request goes on to a new device. Told under the decision lock, so it does no I/O before it returns; a background settle is stopped when the spec's driver says a lease of it would make a seed. */
  leaseNeedsDevice(spec: VirtualSpec): void;
  /** why: ADR 0122 §2: told by the worker's gateway; while true no background settle starts and no seed is listed, and an operator's call and a running settle go on. `false` asks for a check at once. */
  setDrained(drained: boolean): void;
  settle(
    spec: VirtualSpec,
    options: { readonly onProgress: (progress: SeedSettleProgress) => void },
  ): Promise<SeedSettleResult>;
}
