import type { EventBus } from "../bus/index.js";
import type { Clock, TimerHandle } from "../ports/clock/index.js";
import { type Logger, NoopLogger } from "../ports/logging/index.js";
import { type Config } from "../core/config/index.js";
import { type LeaseRecord, type SerializedDecision } from "../core/domain/index.js";
import { type DriverCatalog } from "../core/index.js";
import {
  BackendNotRunningError,
  type DeviceRecord,
  type DriverReality,
  type Platform,
  type VirtualDevice,
  type ObservedDevice,
  type ObservedMark,
} from "../driver-api/index.js";

export interface HealthMonitorRegistry {
  readonly snapshot: {
    readonly virtualDevices: readonly VirtualDevice[];
    readonly leases: readonly LeaseRecord[];
  };
  markRecoveryAttempt(deviceId: string, at: number): Promise<DeviceRecord>;
  clearRecovery(deviceId: string): Promise<DeviceRecord>;
  forgetRecoveryAttempt(deviceId: string): Promise<DeviceRecord>;
}

export interface HealthMonitorLifecycle {
  recoverLeased(target: VirtualDevice, leaseId: string): Promise<VirtualDevice | undefined>;
}

export interface DeviceLostReleaser {
  releaseDeviceLost(leaseId: string): Promise<void>;
}

export interface LeaseHealthMonitorOptions {
  readonly clock: Clock;
  readonly config: Pick<Config, "health">;
  /** why: Each registry write runs in it, so it neither undoes nor is undone by another writer's commit. */
  readonly decisions: Pick<SerializedDecision, "run">;
  readonly drivers: DriverCatalog;
  readonly eventBus: EventBus;
  readonly lifecycle: HealthMonitorLifecycle;
  readonly logger?: Logger;
  readonly registry: HealthMonitorRegistry;
  readonly releaser: DeviceLostReleaser;
}

type GiveUpReason = "attempts-exhausted" | "device-missing" | "provenance-drift" | "unsandboxed";

interface CrashCounters {
  missing: number;
  stopped: number;
}

export class LeaseHealthMonitor {
  readonly #counters = new Map<string, CrashCounters>();
  readonly #inFlight = new Set<string>();
  readonly #logger: Logger;
  readonly #pendingBackoffs = new Map<TimerHandle, () => void>();
  readonly #running = new Set<Promise<void>>();
  #disposed = false;
  #tickTimer: TimerHandle | undefined;

  constructor(private readonly options: LeaseHealthMonitorOptions) {
    this.#logger = options.logger?.child("lease-health-monitor") ?? new NoopLogger();
  }

  /**
   * why: Arms the recurring probe tick. Deliberately not done in the constructor:
   * `createLeasing` (and its tests) construct their dependencies while driving a
   * `FakeClock` directly, and a self-arming monitor would inject surprise
   * `listManaged()` driver calls into every one of those tests.
   */
  start(): void {
    if (this.#disposed || !this.options.config.health.enabled) {
      return;
    }
    this.#armTick();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    if (this.#tickTimer !== undefined) {
      this.options.clock.cancel(this.#tickTimer);
      this.#tickTimer = undefined;
    }
    for (const [timer, resolve] of this.#pendingBackoffs) {
      this.options.clock.cancel(timer);
      resolve();
    }
    this.#pendingBackoffs.clear();
  }

  /**
   * why: Resolves once the running tick and every recovery have ended, including work a finishing
   * one starts. Call after `dispose()`: a disposed monitor starts no recovery, so this ends.
   */
  async settle(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.allSettled(this.#running);
    }
  }

  #track(work: Promise<void>): void {
    this.#running.add(work);
    void work.finally(() => this.#running.delete(work));
  }

  #armTick(): void {
    if (this.#disposed) {
      return;
    }
    this.#tickTimer = this.options.clock.setTimer(
      this.options.config.health.probeIntervalMs,
      () => {
        this.#tickTimer = undefined;
        this.#track(
          this.#runTick().then(
            () => this.#armTick(),
            (error: unknown) => {
              this.#logger.error("health monitor tick failed", { error: summarizeError(error) });
              this.#armTick();
            },
          ),
        );
      },
    );
  }

  /**
   * why: One probe pass: poll each affected platform's driver once, classify every
   * leased virtual device (a leased physical device is not observed), and kick off (but never await) recovery for the ones that
   * need it. Recovery runs detached so a slow reboot never blocks the next
   * tick -- only per-device dispatch is guarded, via `#inFlight`.
   */
  async #runTick(): Promise<void> {
    const snapshot = this.options.registry.snapshot;
    const leased = snapshot.virtualDevices.filter((device) => device.state === "leased");
    this.#dropStaleCounters(leased);

    const observedByPlatform = await this.#pollDrivers(leased);

    for (const device of leased) {
      if (this.#inFlight.has(device.id)) {
        continue;
      }
      const lease = snapshot.leases.find((candidate) => candidate.deviceId === device.id);
      if (lease === undefined) {
        // why: A release is racing this tick; nothing to classify against.
        this.#counters.delete(device.id);
        continue;
      }
      const reality = observedByPlatform.get(device.spec.platform);
      if (reality === undefined) {
        // why: This platform's listManaged() failed this tick; skip rather than misread it as a crash.
        continue;
      }
      if (
        device.spec.backend !== undefined &&
        reality.unreadableBackends?.includes(device.spec.backend)
      ) {
        // why: The listing could not read this device's backend (its engine is down): not a crash.
        continue;
      }
      const observed = reality.devices.find(
        (candidate) => candidate.deviceId === device.driverDeviceId,
      );
      try {
        const shouldRecover = await this.#classify(device, lease, observed);
        if (shouldRecover) {
          this.#dispatchRecovery(device, lease);
        }
      } catch (error: unknown) {
        // why: Classification writes to the registry (clearRecovery), which throws if the
        // device disappeared between this tick's snapshot and the write. One device's
        // bad luck must not cost the remaining leased devices their turn this tick.
        this.#logger.warn("failed to classify leased device", {
          deviceId: device.id,
          error: summarizeError(error),
        });
      }
    }
  }

  #dropStaleCounters(leased: readonly VirtualDevice[]): void {
    const leasedIds = new Set(leased.map((device) => device.id));
    for (const deviceId of this.#counters.keys()) {
      if (!leasedIds.has(deviceId)) {
        this.#counters.delete(deviceId);
      }
    }
  }

  async #pollDrivers(
    leased: readonly VirtualDevice[],
  ): Promise<ReadonlyMap<Platform, DriverReality>> {
    const observedByPlatform = new Map<Platform, DriverReality>();
    const platforms = new Set(leased.map((device) => device.spec.platform));
    for (const platform of platforms) {
      try {
        const reality = await this.options.drivers.get(platform).listManaged();
        observedByPlatform.set(platform, reality);
      } catch (error: unknown) {
        // why: One bad shell-out must never be read as evidence of a crash.
        this.#logger.warn("listManaged failed; skipping platform for this tick", {
          error: summarizeError(error),
          platform,
        });
      }
    }
    return observedByPlatform;
  }

  async #classify(
    device: VirtualDevice,
    lease: LeaseRecord,
    observed: ObservedDevice | undefined,
  ): Promise<boolean> {
    const counters = this.#counters.get(device.id) ?? { missing: 0, stopped: 0 };
    this.#counters.set(device.id, counters);

    if (observed === undefined) {
      return this.#classifyMissing(device, lease, counters);
    }
    if (observed.runState === "running") {
      return this.#classifyRunning(device, lease, counters, observed);
    }
    if (observed.runState === "transitioning") {
      // why: `Booting` / `Shutting Down` / adb-offline: inconclusive, leave counters unchanged.
      return false;
    }
    return this.#classifyStopped(counters);
  }

  async #classifyMissing(
    device: VirtualDevice,
    lease: LeaseRecord,
    counters: CrashCounters,
  ): Promise<boolean> {
    counters.missing += 1;
    counters.stopped = 0;
    if (counters.missing >= this.options.config.health.stableObservations) {
      await this.#giveUp(device, lease, "device-missing", device.recoveryAttempts ?? 0, undefined);
    }
    return false;
  }

  async #classifyRunning(
    device: VirtualDevice,
    lease: LeaseRecord,
    counters: CrashCounters,
    observed: ObservedDevice,
  ): Promise<boolean> {
    counters.missing = 0;
    counters.stopped = 0;
    if (observed.sandboxed === false) {
      // why: ADR 0103 §3: a booted simulator without its sandbox is never recovered, because a boot would not make the app inside it safe; the lease is lost and the device destroyed.
      await this.#giveUp(device, lease, "unsandboxed", device.recoveryAttempts ?? 0, undefined);
      return false;
    }
    if (device.recoveringSince !== undefined || device.recoveryAttempts !== undefined) {
      await this.options.decisions.run(() => this.options.registry.clearRecovery(device.id));
    }
    // why: A stopped device cannot be read reliably (Android's erasable mark lives on the
    // userdata partition, reachable only over adb while the emulator runs), so provenance
    // drift is only ever trusted while the device is running.
    const drift = observed.mark === undefined ? undefined : provenanceDrift(observed.mark);
    if (drift !== undefined) {
      await this.#giveUp(device, lease, "provenance-drift", device.recoveryAttempts ?? 0, drift);
    }
    return false;
  }

  #classifyStopped(counters: CrashCounters): boolean {
    counters.stopped += 1;
    counters.missing = 0;
    return counters.stopped >= this.options.config.health.stableObservations;
  }

  #dispatchRecovery(device: VirtualDevice, lease: LeaseRecord): void {
    if (this.#disposed) {
      return;
    }
    if (this.#inFlight.size >= this.options.config.health.maxConcurrentRecoveries) {
      // why: Cap reached; this device's counters stay elevated and it is retried next tick.
      return;
    }
    this.#inFlight.add(device.id);
    this.#track(
      this.#recover(device, lease)
        .catch((error: unknown) => {
          this.#logger.error("unexpected error recovering device", {
            deviceId: device.id,
            error: summarizeError(error),
          });
        })
        .finally(() => this.#inFlight.delete(device.id)),
    );
  }

  async #recover(device: VirtualDevice, lease: LeaseRecord): Promise<void> {
    // why: The attempt count is read from the registry inside the lock, never from the tick's snapshot, which a wait's `forgetRecoveryAttempt` may have outdated while the tick was listing.
    const decided = await this.options.decisions.run(async () => {
      const attemptsSoFar =
        this.options.registry.snapshot.virtualDevices.find(
          (candidate) => candidate.id === device.id,
        )?.recoveryAttempts ?? 0;
      if (attemptsSoFar >= this.options.config.health.maxRecoveryAttempts) {
        return { attemptsSoFar, exhausted: true as const };
      }
      const recorded = await this.options.registry.markRecoveryAttempt(
        device.id,
        this.options.clock.now(),
      );
      return { attempt: recorded.recoveryAttempts ?? attemptsSoFar + 1, exhausted: false as const };
    });
    if (decided.exhausted) {
      await this.#giveUp(device, lease, "attempts-exhausted", decided.attemptsSoFar, undefined);
      return;
    }
    const attempt = decided.attempt;

    if (attempt === 1) {
      // why: A fact about the crash itself, not about each retry -- fired once per crash.
      this.options.eventBus.emit(
        "device.crash-detected",
        {
          deviceId: device.id,
          leaseId: lease.id,
          observed: "stopped",
          platform: device.spec.platform,
        },
        "lease-health-monitor",
      );
    } else {
      await this.#wait(this.options.config.health.recoveryBackoffMs * 2 ** (attempt - 2));
      if (this.#disposed) {
        return;
      }
    }

    await this.#attemptReboot(device, lease, attempt);
  }

  async #attemptReboot(device: VirtualDevice, lease: LeaseRecord, attempt: number): Promise<void> {
    const startedAt = this.options.clock.now();
    let recovered: VirtualDevice | undefined;
    try {
      recovered = await this.options.lifecycle.recoverLeased(device, lease.id);
    } catch (error: unknown) {
      if (error instanceof BackendNotRunningError) {
        // why: ADR 0102 §7: a backend whose engine stopped answering after the listing is a wait, not a failed reboot: the lease runs on, and the attempt is taken back so it is not counted while earlier failed ones stay.
        this.#logger.warn("recovery waits: the device's backend is not running", {
          attempt,
          deviceId: device.id,
        });
        await this.options.decisions.run(() =>
          this.options.registry.forgetRecoveryAttempt(device.id),
        );
        return;
      }
      this.#logger.warn("recovery reboot attempt failed", {
        attempt,
        deviceId: device.id,
        error: summarizeError(error),
      });
      if (attempt >= this.options.config.health.maxRecoveryAttempts) {
        await this.#giveUp(device, lease, "attempts-exhausted", attempt, summarizeError(error));
      }
      return;
    }

    if (recovered === undefined) {
      // why: The world changed under us -- lease released, TTL expired, device claimed
      // elsewhere. Not a failure: nothing more to do for this device.
      this.#counters.delete(device.id);
      return;
    }

    await this.options.decisions.run(() => this.options.registry.clearRecovery(device.id));
    this.#counters.delete(device.id);
    this.options.eventBus.emit(
      "device.recovered",
      {
        attempts: attempt,
        deviceId: device.id,
        duration: this.options.clock.now() - startedAt,
        leaseId: lease.id,
        platform: device.spec.platform,
      },
      "lease-health-monitor",
    );
  }

  async #giveUp(
    device: VirtualDevice,
    lease: LeaseRecord,
    reason: GiveUpReason,
    attempts: number,
    error: string | undefined,
  ): Promise<void> {
    this.options.eventBus.emit(
      "device.recovery-failed",
      {
        attempts,
        deviceId: device.id,
        error: error ?? "",
        leaseId: lease.id,
        platform: device.spec.platform,
        reason,
      },
      "lease-health-monitor",
    );

    try {
      await this.options.releaser.releaseDeviceLost(lease.id);
    } catch (releaseError: unknown) {
      // why: Must never kill the tick loop; the lease stays live and is retried next tick.
      this.#logger.error("releaseDeviceLost failed", {
        deviceId: device.id,
        error: summarizeError(releaseError),
        leaseId: lease.id,
      });
    }

    this.#counters.delete(device.id);
  }

  #wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.options.clock.setTimer(ms, () => {
        this.#pendingBackoffs.delete(timer);
        resolve();
      });
      this.#pendingBackoffs.set(timer, resolve);
    });
  }
}

type ProvenanceDrift = "durable-mark-missing" | "erased" | "mark-mismatch";

/**
 * why: Mirrors `provenanceDrift` in doctor.ts, which is not exported and this
 * module may not edit that file. See its comment for the full reasoning on
 * `erased` / `mark-mismatch` / `durable-mark-missing`.
 */
function provenanceDrift(mark: ObservedMark): ProvenanceDrift | undefined {
  if (mark.durable === undefined) {
    return "durable-mark-missing";
  }
  if (!mark.erasableReadable) {
    return undefined;
  }
  if (mark.erasable === undefined) {
    return "erased";
  }
  return mark.erasable === mark.durable ? undefined : "mark-mismatch";
}

function summarizeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return String(error);
}
