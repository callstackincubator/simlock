import type { EventMap } from "../../bus/index.js";
import { type Logger, NoopLogger } from "../../ports/logging/index.js";
import type { TimerHandle } from "../../ports/clock/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import { capacityDevices } from "../capacity/index.js";
import {
  type Platform,
  type VirtualSpec,
  type VirtualState,
  type DriverSource,
} from "../../driver-api/index.js";
import { SeedSettleFailedError, SeedSettlerStoppedError } from "../errors/index.js";
import { stableError } from "../../shared/stable-error/index.js";
import {
  CHECK_INTERVAL_MS,
  EARLY_SETTLE_CAP_MS,
  nextSettle,
  quietAt,
  type SettleCandidate,
} from "./policy.js";
import type {
  SeedSettleProgress,
  SeedSettleResult,
  SeedSettler,
  SeedSettlerOptions,
  SettlerDriver,
} from "./types.js";

/** why: a driver's `listSources` can walk a whole sources folder, and its `needsSeedMake` reads the same listing; a call that waits longer ends and the next one tries again. */
const BOUND_MS = 60_000;

/** why: a seed that cannot settle must not boot a device at every check (ADR 0090 §2). */
const RETRY_AFTER_FAILURE_MS = 60 * 60_000;

/** why: an operator's call waits at most this long from its arrival; the settle it started goes on (ADR 0090 §4). */
const OPERATOR_WAIT_MS = 60 * 60_000;

/** why: an operator's run that must give back its reservation and wait: the pressure came while it made the seed. */
class Requeue extends Error {}

class ListSourcesTimeout extends Error {
  constructor() {
    super("listing sources took longer than 60 s");
    this.name = "ListSourcesTimeout";
  }
}

class NeedsSeedMakeTimeout extends Error {
  constructor() {
    super("the driver's answer took longer than 60 s");
    this.name = "NeedsSeedMakeTimeout";
  }
}

type AbortReason = "memory-pressure" | "daemon-stopping" | "nuke" | "seed-make";

/** why: an operator's `simlock seed` call waiting for its kind's seed to be settled. */
interface OperatorEntry {
  readonly spec: VirtualSpec;
  readonly specKey: string;
  readonly onProgress: (progress: SeedSettleProgress) => void;
  readonly resolve: (result: SeedSettleResult) => void;
  readonly reject: (error: unknown) => void;
  /** why: the kind has no fresh ready seed yet, so the run starts with a make. */
  needsMake: boolean;
  /** why: once the seed is known (listed or made), the call is matched to the settle running on it (ADR 0090). */
  sourceId?: string;
  /** why: the wait reason the caller was last told, so a repeated check does not tell it again. */
  lastWaiting?: string | undefined;
}

/** why: what one settle works on: the driver, the kind of the quick seed, and who asked. */
interface Target {
  readonly driver: SettlerDriver;
  readonly platform: Platform;
  readonly kind: Pick<VirtualSpec, "model" | "osVersion" | "imageTag">;
  readonly sourceId?: string;
  /** why: the plain leases copied from the quick seed, as its driver listed them. */
  readonly leases?: number;
  readonly operator?: OperatorEntry;
  /** why: ADR 0119 §3: set only for an early settle; the driver saves the copy that long after it is ready. */
  readonly capAfterReadyMs?: number;
}

interface ChosenSeed {
  readonly sourceId: string;
  readonly leases: number;
  readonly imageTag?: string;
}

interface Running {
  readonly platform: Platform;
  readonly controller: AbortController;
  /** why: an operator's settle is never stopped for a seed make (ADR 0123 §2). */
  readonly operator: boolean;
  abortReason?: AbortReason;
  /** why: ADR 0123 §1: the kinds the driver was asked about during this settle; one question per kind. */
  readonly asked: Set<string>;
  /** why: the seed the driver was called for, so a call for it joins this run and a failure delays it. */
  sourceId?: string;
  /** why: the image tag of that seed, which a call that named none leaves out of the target's kind. */
  imageTag?: string | undefined;
  done: Promise<void>;
}

interface Held {
  release(): void;
}

/** why: a field `exactOptionalPropertyTypes` lets a caller leave out, never set to undefined. */
const tagField = (imageTag: string | undefined): { imageTag?: string } =>
  imageTag === undefined ? {} : { imageTag };

const sizeField = (sizeBytes: number | undefined): { sizeBytes?: number } =>
  sizeBytes === undefined ? {} : { sizeBytes };

export function createSeedSettler(options: SeedSettlerOptions): SeedSettler {
  return new SeedSettlerImpl(options);
}

class SeedSettlerImpl implements SeedSettler {
  readonly #logger: Logger;
  #timer: TimerHandle | undefined;
  #started = false;
  #stopped = false;
  #stopping = false;
  #holds = 0;
  /** why: a settle ended while a hold was on and its wake to the leasing queue waits for the last hold to end. */
  #wakeOwed = false;
  #checking = false;
  #again = false;
  #underWay = 0;
  #lastActivityAt: number | undefined;
  /** why: the state each virtual device was in at the last commit, so a boot and a departure are seen as they happen. */
  #devices = new Map<string, VirtualState>();
  /** why: ADR 0107 §1: when each device the settler saw boot booted; a device present at start has none. */
  readonly #bootedAt = new Map<string, number>();
  #running: Running | undefined;
  readonly #operators: OperatorEntry[] = [];
  /** why: an operator's call whose listing has not ended is in no line yet, and still keeps a background settle running (ADR 0123 §2). */
  #admitting = 0;
  readonly #failedUntil = new Map<string, number>();
  /** why: ADR 0119: the seeds the last listing found (the early drivers' only while the worker was not quiet); between listings the settler decides on them. */
  #kept: readonly (SettleCandidate & { readonly target: Target })[] = [];
  #wasWaiting = false;
  #drained = false;
  #listedAt = 0;
  #keptEarlyOnly = false;
  /** why: a mark counts a change that can make a candidate; a listing records the count it began under, so a mark made while it ran still shows. */
  #marks = 0;
  #listedMarks = -1;
  /** why: a nuke clears the kept list; a listing that began before it ends holds seeds the nuke may have deleted, so it keeps nothing. */
  #listHolds = 0;
  readonly #cleanups: (() => void)[] = [];

  constructor(private readonly options: SeedSettlerOptions) {
    this.#logger = options.logger?.child("seed-settler") ?? new NoopLogger();
  }

  start(): void {
    this.#started = true;
    this.#devices = presentDevices(this.options.registry.snapshot.virtualDevices);
    this.options.registry.onCommit(() => this.#devicesChanged());
    this.#cleanups.push(
      this.options.capacity.onBootActivity((underWay) => {
        const dropped = this.#underWay > 0 && underWay === 0;
        this.#underWay = underWay;
        if (dropped) {
          this.#lastActivityAt = this.options.clock.now();
          this.#requestCheck();
        }
      }),
      this.options.memoryPressure.onReading(() => {
        if (this.#pressureStep() === "new-devices-paused") this.#abort("memory-pressure");
        this.#requestCheck();
      }),
    );
    this.#arm(CHECK_INTERVAL_MS);
  }

  beginStop(): void {
    this.#stopping = true;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopped = true;
    for (const entry of this.#operators.splice(0)) entry.reject(new SeedSettlerStoppedError());
    if (this.#timer !== undefined) this.options.clock.cancel(this.#timer);
    for (const cleanup of this.#cleanups) cleanup();
    this.#abort("daemon-stopping");
    await this.#running?.done;
  }

  async holdWhile<Result>(work: () => Promise<Result>, platform?: Platform): Promise<Result> {
    this.#holds += 1;
    this.#listHolds += 1;
    try {
      const running = this.#running;
      if (running !== undefined && (platform === undefined || running.platform === platform)) {
        this.#abort("nuke");
        await running.done;
      }
      return await work();
    } finally {
      this.#holds -= 1;
      this.#listHolds += 1;
      this.#kept = [];
      this.#marks += 1;
      if (this.#holds === 0) {
        this.#requestCheck();
        if (this.#wakeOwed) {
          this.#wakeOwed = false;
          this.options.notifyAvailability();
        }
      }
    }
  }

  setDrained(drained: boolean): void {
    if (this.#drained === drained) return;
    this.#drained = drained;
    if (!drained) this.#requestCheck();
  }

  leaseNeedsDevice(spec: VirtualSpec): void {
    const running = this.#running;
    if (!this.#stoppable(running) || spec.baseline !== undefined) return;
    const driver = this.#driverOf(spec.platform);
    if (driver?.needsSeedMake === undefined) return;
    // why: the backend is part of the kind: a Redroid answer says nothing about an avd lease of the same model and version.
    const kind = [
      spec.platform,
      spec.backend ?? "",
      spec.model,
      spec.osVersion,
      spec.imageTag ?? "",
    ].join("|");
    if (running.asked.has(kind)) return;
    running.asked.add(kind);
    void this.#askSeedMake(driver.needsSeedMake.bind(driver), spec, running, kind);
  }

  /** why: ADR 0123 §1: a question that fails or has no answer says nothing about a missing seed, so the settle goes on and the next need asks again. `leaseNeedsDevice` runs inside the decision lock, so the driver is asked only after the lock has been taken and let go once more (no driver I/O in it). */
  async #askSeedMake(
    ask: (spec: VirtualSpec) => Promise<boolean>,
    spec: VirtualSpec,
    running: Running,
    kind: string,
  ): Promise<void> {
    let makes: boolean;
    try {
      makes = await this.#bounded(
        this.options.decisions.run(() => undefined).then(() => ask(spec)),
        () => new NeedsSeedMakeTimeout(),
      );
    } catch (error: unknown) {
      running.asked.delete(kind);
      this.#logger.warn("could not tell whether a lease makes a new seed", {
        error: stableError(error),
      });
      return;
    }
    if (makes && this.#running === running && this.#stoppable(running)) {
      this.#abort("seed-make");
    }
  }

  /** why: ADR 0123 §2: a background settle with no operator's call in line or being admitted; it is read again after the driver answers. */
  #stoppable(running: Running | undefined): running is Running {
    return (
      running !== undefined &&
      !running.operator &&
      running.abortReason === undefined &&
      this.#operators.length === 0 &&
      this.#admitting === 0
    );
  }

  settle(
    spec: VirtualSpec,
    { onProgress }: { readonly onProgress: (progress: SeedSettleProgress) => void },
  ): Promise<SeedSettleResult> {
    if (this.#stopping) return Promise.reject(new SeedSettlerStoppedError());
    return new Promise((resolve, reject) => {
      const timer = this.options.clock.setTimer(OPERATOR_WAIT_MS, () => {
        const queued = this.#operators.indexOf(entry);
        if (queued >= 0) this.#operators.splice(queued, 1);
        reject(
          new SeedSettleFailedError(
            spec.platform,
            spec.model,
            "timed-out",
            `seed ${spec.model} was not settled within 60 minutes`,
          ),
        );
      });
      const entry: OperatorEntry = {
        needsMake: true,
        onProgress,
        reject: (error) => {
          this.options.clock.cancel(timer);
          reject(error);
        },
        resolve: (result) => {
          this.options.clock.cancel(timer);
          resolve(result);
        },
        spec,
        specKey: [spec.platform, spec.model, spec.osVersion, spec.imageTag ?? ""].join("|"),
      };
      this.#admitting += 1;
      this.#admit(entry)
        .catch((error: unknown) => {
          reject(
            new SeedSettleFailedError(
              spec.platform,
              spec.model,
              "failed",
              `seed ${spec.model} could not be settled: ${errorMessage(error)}`,
            ),
          );
        })
        .finally(() => {
          this.#admitting -= 1;
        });
    });
  }

  async #admit(entry: OperatorEntry): Promise<void> {
    const driver = this.#driverOf(entry.spec.platform);
    if (driver?.ensureSeed === undefined || driver.settleSeed === undefined) {
      throw new Error(`no ${entry.spec.platform} driver settles seeds`);
    }
    const { spec } = entry;
    const imageTag = spec.imageTag ?? (await this.#defaultImageTag(driver, spec));
    const found = (await this.#listBounded(driver)).find(
      (source) =>
        source.kind === "seed" &&
        source.orphan !== true &&
        source.staleReason === undefined &&
        source.model === spec.model &&
        source.osVersion === spec.osVersion &&
        (source.imageTag ?? "") === (imageTag ?? ""),
    );
    if (found?.settled === true) {
      entry.resolve({
        outcome: "already-settled",
        sourceId: found.id,
        ...sizeField(found.sizeBytes),
        ...tagField(found.imageTag),
      });
      return;
    }
    entry.needsMake = found === undefined;
    if (found !== undefined) entry.sourceId = found.id;
    this.#operators.push(entry);
    this.#requestCheck();
  }

  /** why: ADR 0107 §1: stamps a device that enters a running state and notes when one leaves, which wakes a check at once. */
  #devicesChanged(): void {
    if (this.#stopped) return;
    const now = this.options.clock.now();
    const present = presentDevices(this.options.registry.snapshot.virtualDevices);
    for (const [id, state] of present) {
      if (RUNNING.has(state) && !RUNNING_BEFORE.has(this.#devices.get(id))) {
        this.#bootedAt.set(id, now);
      }
    }
    if ([...present.keys()].some((id) => !this.#devices.has(id))) this.#marks += 1;
    const gone = [...this.#devices.keys()].filter((id) => !present.has(id));
    for (const id of gone) this.#bootedAt.delete(id);
    this.#devices = present;
    if (this.#requestsEnded()) this.#requestCheck();
    if (gone.length > 0) {
      this.#lastActivityAt = now;
      this.#requestCheck();
    }
  }

  /** why: ADR 0119 §2: the last open virtual request just ended, so a background settle may start at once. */
  #requestsEnded(): boolean {
    const waiting = this.#leaseWaiting();
    const ended = this.#wasWaiting && !waiting;
    this.#wasWaiting = waiting;
    return ended;
  }

  /** why: ADR 0119 §2: a request for a physical device never needs a slot, so only a virtual one holds a background settle. */
  #leaseWaiting(): boolean {
    return this.options.registry
      .leaseRequests()
      .some((record) => record.state === "open" && record.request.physical !== true);
  }

  #quietView(): { readonly lastActivityAt?: number; readonly bootedAt: readonly number[] } {
    return {
      bootedAt: [...this.#bootedAt.values()],
      ...(this.#lastActivityAt === undefined ? {} : { lastActivityAt: this.#lastActivityAt }),
    };
  }

  #driverOf(platform: Platform): SettlerDriver | undefined {
    return this.options.drivers.find((driver) => driver.platform === platform);
  }

  #emit<Name extends "seed.settle-started" | "seed.settle-ended">(
    name: Name,
    target: Target,
    seed: ChosenSeed,
    fields: Omit<EventMap[Name], "platform" | "model" | "osVersion" | "imageTag" | "sourceId">,
  ): void {
    const { model, osVersion } = target.kind;
    const imageTag = seed.imageTag ?? target.kind.imageTag;
    this.options.eventBus.emit(
      name,
      {
        model,
        osVersion,
        platform: target.platform,
        sourceId: seed.sourceId,
        ...(imageTag === undefined ? {} : { imageTag }),
        ...fields,
      } as EventMap[Name],
      "seed-settler",
    );
  }

  #pressureStep() {
    return this.options.memoryPressure.current()?.step ?? "none";
  }

  #abort(reason: AbortReason): void {
    const running = this.#running;
    if (running === undefined || running.abortReason !== undefined) return;
    running.abortReason = reason;
    running.controller.abort(reason);
  }

  #arm(delayMs: number): void {
    if (this.#stopped) return;
    if (this.#timer !== undefined) this.options.clock.cancel(this.#timer);
    this.#timer = this.options.clock.setTimer(Math.max(1, delayMs), () => {
      this.#timer = undefined;
      this.#requestCheck();
    });
  }

  #requestCheck(): void {
    if (!this.#started || this.#stopping || this.#holds > 0) return;
    if (this.#checking) {
      this.#again = true;
      return;
    }
    this.#checking = true;
    void (async () => {
      let nextDelay = CHECK_INTERVAL_MS;
      try {
        do {
          this.#again = false;
          nextDelay = await this.#check();
        } while (this.#again);
      } catch (error: unknown) {
        this.#logger.warn("a seed settle check failed", { error: stableError(error) });
      } finally {
        this.#checking = false;
        this.#arm(nextDelay);
      }
    })();
  }

  /** why: ADR 0119: a kept candidate becomes eligible when its failure delay ends, with no listing or device change to wake a check, so the next check is armed no later than that. */
  async #check(): Promise<number> {
    const delay = await this.#decideCheck();
    const now = this.options.clock.now();
    let next = delay;
    for (const { failedUntil } of this.#kept) {
      if (failedUntil !== undefined && failedUntil > now) next = Math.min(next, failedUntil - now);
    }
    return next;
  }

  async #decideCheck(): Promise<number> {
    const gate = await this.#decide([]);
    if (gate.kind === "settle") {
      await this.#beginOperator(gate.specKey);
      return CHECK_INTERVAL_MS;
    }
    if (gate.reason !== "quiet" && gate.reason !== "no-candidate") return CHECK_INTERVAL_MS;
    const quiet = gate.reason === "no-candidate";
    const candidates = await this.#listForCheck(quiet);
    // why: a listing can take long, so the wait to the quiet time is measured after it.
    const idle = quiet ? CHECK_INTERVAL_MS : quietAt(this.#quietView()) - this.options.clock.now();
    if (candidates === undefined) return Math.min(CHECK_INTERVAL_MS, idle);
    const decision = await this.#decide(candidates);
    if (decision.kind !== "settle") return idle;
    const chosen = candidates.find(
      (candidate) =>
        candidate.platform === decision.platform && candidate.sourceId === decision.sourceId,
    );
    if (chosen !== undefined) {
      await this.#begin(
        decision.early ? { ...chosen.target, capAfterReadyMs: EARLY_SETTLE_CAP_MS } : chosen.target,
      );
    }
    return idle;
  }

  async #listForCheck(
    quiet: boolean,
  ): Promise<readonly (SettleCandidate & { readonly target: Target })[] | undefined> {
    try {
      return await this.#keptCandidates(!quiet);
    } catch (error: unknown) {
      this.#logger.warn("could not list seeds to settle", { error: stableError(error) });
      return undefined;
    }
  }

  #reportWaiting(reason: string): void {
    if (reason !== "settle-running" && reason !== "memory-pressure" && reason !== "disk-pressure") {
      return;
    }
    for (const entry of this.#operators) {
      if (entry.lastWaiting === reason) continue;
      entry.lastWaiting = reason;
      entry.onProgress({ reason, stage: "waiting" });
    }
  }

  async #beginOperator(specKey: string | undefined): Promise<void> {
    const index = this.#operators.findIndex((entry) => entry.specKey === specKey);
    const entry = this.#operators[index];
    const driver = entry === undefined ? undefined : this.#driverOf(entry.spec.platform);
    if (entry === undefined || driver === undefined) return;
    this.#operators.splice(index, 1);
    // why: a call that runs again after a wait reports its waits and its make afresh.
    const waitedFor = entry.lastWaiting;
    entry.lastWaiting = undefined;
    const started = await this.#begin({
      driver,
      operator: entry,
      kind: entry.spec,
      platform: entry.spec.platform,
    });
    if (!started) {
      this.#operators.unshift(entry);
      // why: a refused reservation is told once per wait, like every other wait.
      entry.lastWaiting = "capacity";
      if (waitedFor !== "capacity") entry.onProgress({ reason: "capacity", stage: "waiting" });
    }
  }

  async #decide(candidates: readonly SettleCandidate[]) {
    const diskFreeBytes = await this.options.filesystem.diskFree(this.options.diskPath ?? ".");
    const decision = nextSettle({
      candidates,
      diskFreeBytes,
      freeBytesThreshold: this.options.diskPressure.freeBytesThreshold,
      now: this.options.clock.now(),
      operator: this.#operators.map(({ sourceId, spec, specKey }) => ({
        platform: spec.platform,
        specKey,
        ...(sourceId === undefined ? {} : { sourceId }),
      })),
      leaseWaiting: this.#leaseWaiting(),
      drained: this.#drained,
      pressure: this.#pressureStep(),
      running: this.#running !== undefined,
      underWay: this.#underWay,
      ...this.#quietView(),
    });
    if (decision.kind === "wait") this.#reportWaiting(decision.reason);
    return decision;
  }

  /** why: ADR 0119: a listing runs `simctl list` or walks the system images, so a worker lists only when something that can make a candidate changed, or 5 minutes passed, or the kept list holds only the early drivers' seeds and the worker is now quiet. */
  async #keptCandidates(
    earlyOnly: boolean,
  ): Promise<readonly (SettleCandidate & { readonly target: Target })[]> {
    const now = this.options.clock.now();
    if (
      this.#marks !== this.#listedMarks ||
      now - this.#listedAt >= CHECK_INTERVAL_MS ||
      (this.#keptEarlyOnly && !earlyOnly)
    ) {
      const marks = this.#marks;
      const holds = this.#listHolds;
      // why: a failed listing leaves nothing kept, not the list from before the settle that asked for it.
      this.#kept = [];
      try {
        const found = await this.#candidates(earlyOnly);
        if (holds === this.#listHolds) this.#kept = found;
      } finally {
        this.#listedAt = now;
        this.#listedMarks = marks;
        this.#keptEarlyOnly = earlyOnly;
      }
    }
    return this.#kept;
  }

  async #candidates(
    earlyOnly: boolean,
  ): Promise<readonly (SettleCandidate & { readonly target: Target })[]> {
    const lists = await Promise.all(
      this.options.drivers.map(async (driver) => {
        if (driver.settleSeed === undefined) return [];
        if (earlyOnly && driver.settlesSeedsEarly !== true) return [];
        const sources = await this.#listBounded(driver);
        return sources.filter(isQuickSeed).map((source) => ({
          early: driver.settlesSeedsEarly === true,
          leases: source.leases ?? 0,
          platform: driver.platform,
          sourceId: source.id,
          ...this.#failure(driver.platform, source.id),
          target: {
            driver,
            kind: {
              model: source.model,
              osVersion: source.osVersion,
              ...(source.imageTag === undefined ? {} : { imageTag: source.imageTag }),
            },
            leases: source.leases ?? 0,
            platform: driver.platform,
            sourceId: source.id,
          },
        }));
      }),
    );
    return lists.flat();
  }

  #failure(platform: Platform, sourceId: string): { readonly failedUntil?: number } {
    const until = this.#failedUntil.get(`${platform}:${sourceId}`);
    return until === undefined ? {} : { failedUntil: until };
  }

  /** why: a call that names no tag is answered by the seed the driver would make for it; a driver that cannot say (no image installed yet) leaves the call to its make, which refuses with the reason. */
  async #defaultImageTag(driver: SettlerDriver, spec: VirtualSpec): Promise<string | undefined> {
    if (driver.defaultSeedImageTag === undefined) return undefined;
    try {
      return await this.#bounded(
        driver.defaultSeedImageTag(spec),
        () => new NeedsSeedMakeTimeout(),
      );
    } catch {
      return undefined;
    }
  }

  #listBounded(driver: SettlerDriver): Promise<readonly DriverSource[]> {
    return this.#bounded(driver.listSources(), () => new ListSourcesTimeout());
  }

  #bounded<Value>(work: Promise<Value>, timedOut: () => Error): Promise<Value> {
    return new Promise((resolve, reject) => {
      const timer = this.options.clock.setTimer(BOUND_MS, () => reject(timedOut()));
      work.then(
        (value) => {
          this.options.clock.cancel(timer);
          resolve(value);
        },
        (error: unknown) => {
          this.options.clock.cancel(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  async #begin(target: Target): Promise<boolean> {
    const held = await this.options.decisions.run((): Held | undefined => {
      if (target.operator === undefined && (this.#leaseWaiting() || this.#drained))
        return undefined;
      let releaseClaim: () => void;
      try {
        // why: seeds and settles stay with the platform's default backend (ADR 0102, ADR 0131 §4), so the claim names it: a removal of the runtime's component matches claims by backend and version.
        const standing = this.#driverOf(target.platform)?.defaultBackend;
        releaseClaim = this.options.components.claimProvision({
          ...(standing === undefined ? {} : { backend: standing }),
          osVersion: target.kind.osVersion,
          platform: target.platform,
        });
      } catch (error: unknown) {
        this.#logger.warn("a seed settle could not claim its runtime", {
          error: stableError(error),
        });
        return undefined;
      }
      const attempt = this.options.capacity.tryReserveProvisioning(
        { mode: "full", platform: target.platform },
        capacityDevices(this.options.registry.snapshot.virtualDevices),
      );
      if (!attempt.ok) {
        releaseClaim();
        return undefined;
      }
      return {
        release: () => {
          attempt.reservation.release();
          releaseClaim();
        },
      };
    });
    if (held === undefined) return false;
    if (this.#holds > 0 || this.#stopping) {
      held.release();
      return false;
    }
    const running: Running = {
      platform: target.platform,
      operator: target.operator !== undefined,
      asked: new Set(),
      controller: new AbortController(),
      done: Promise.resolve(),
    };
    this.#running = running;
    running.done = this.#execute(target, running, held);
    return true;
  }

  async #execute(target: Target, running: Running, held: Held): Promise<void> {
    try {
      const chosen = await this.#choose(target, running);
      if (chosen !== undefined) await this.#settle(target, running, chosen);
    } catch (error: unknown) {
      this.#ended(target, running, error);
    } finally {
      held.release();
      this.#running = undefined;
      this.#marks += 1;
      // why: a nuke's work closes the queue after the settle it aborted has ended, so a wake now would let a waiting lease start a creation first; the wake comes when the last hold ends.
      if (this.#holds > 0) this.#wakeOwed = true;
      else this.options.notifyAvailability();
      this.#requestCheck();
    }
  }

  /** why: an operator's call makes the seed first; it answers at once for a seed already settled and requeues when pressure appeared during the make. */
  async #choose(target: Target, running: Running): Promise<ChosenSeed | undefined> {
    const { driver, operator } = target;
    if (operator === undefined) {
      if (target.sourceId === undefined || driver.settleSeed === undefined) return undefined;
      return { leases: target.leases ?? 0, sourceId: target.sourceId };
    }
    return this.#ensure(target, running, operator);
  }

  async #ensure(
    target: Target,
    running: Running,
    operator: OperatorEntry,
  ): Promise<ChosenSeed | undefined> {
    if (operator.needsMake) operator.onProgress({ stage: "making" });
    const ensured = await target.driver.ensureSeed?.(operator.spec);
    if (ensured === undefined) throw new Error("the driver cannot make a seed");
    if (ensured.settled) {
      operator.resolve({
        outcome: "already-settled",
        sourceId: ensured.sourceId,
        ...sizeField(ensured.sizeBytes),
        ...tagField(ensured.imageTag),
      });
      return undefined;
    }
    operator.needsMake = false;
    operator.sourceId = ensured.sourceId;
    if (running.abortReason !== undefined || this.#pressureStep() !== "none") {
      throw new Requeue();
    }
    operator.onProgress({ stage: "settling", ...tagField(ensured.imageTag) });
    return ensured;
  }

  async #settle(target: Target, running: Running, chosen: ChosenSeed): Promise<void> {
    const { driver, operator } = target;
    const { leases, sourceId } = chosen;
    if (driver.settleSeed === undefined) return;
    const startedAt = this.options.clock.now();
    running.sourceId = sourceId;
    running.imageTag = chosen.imageTag;
    this.#emit("seed.settle-started", target, chosen, {
      leases,
      trigger: operator === undefined ? "background" : "operator",
    });
    let result;
    try {
      result = await driver.settleSeed(sourceId, settleOptionsOf(target, running));
    } catch (error: unknown) {
      const ended =
        running.abortReason === undefined
          ? { message: errorMessage(error).slice(0, 500), outcome: "failed" as const }
          : { outcome: "aborted" as const, reason: running.abortReason };
      this.#emit("seed.settle-ended", target, chosen, {
        durationMs: this.options.clock.now() - startedAt,
        ...ended,
      });
      throw error;
    }
    this.#emit("seed.settle-ended", target, chosen, {
      durationMs: this.options.clock.now() - startedAt,
      newSourceId: result.sourceId,
      outcome: result.reason === "cap" ? "cap" : "settled",
      ...sizeField(result.sizeBytes),
    });
    const answerTag = chosen.imageTag ?? target.kind.imageTag;
    const answer: SeedSettleResult = {
      outcome: "settled",
      settledAfterMs: result.settledAfterMs,
      sourceId: result.sourceId,
      ...sizeField(result.sizeBytes),
      ...tagField(answerTag),
    };
    operator?.resolve(answer);
    for (const joined of this.#joined(running, operator)) joined.resolve(answer);
  }

  /** why: a call for the kind that settles, or for the seed that settles, takes this run's answer instead of starting another (ADR 0090). */
  #joined(running: Running, operator: OperatorEntry | undefined): OperatorEntry[] {
    const joined = this.#operators.filter(
      (entry) =>
        (running.sourceId !== undefined && entry.sourceId === running.sourceId) ||
        (operator !== undefined && entry.specKey === operator.specKey),
    );
    for (const entry of joined) this.#operators.splice(this.#operators.indexOf(entry), 1);
    return joined;
  }

  /** why: an abort or a requeue is no failure and sets no delay; a stop refuses the operator; anything else is logged and waits an hour. */
  #ended(target: Target, running: Running, error: unknown): void {
    const { operator } = target;
    if (running.abortReason === "daemon-stopping") {
      operator?.reject(new SeedSettlerStoppedError());
      return;
    }
    if (running.abortReason !== undefined || error instanceof Requeue) {
      if (operator !== undefined) this.#operators.unshift(operator);
      return;
    }
    this.#failed(target, running, error);
  }

  #failed(target: Target, running: Running, error: unknown): void {
    const { operator } = target;
    const imageTag = running.imageTag ?? target.kind.imageTag;
    this.#logger.warn("a seed settle failed", {
      message: errorMessage(error),
      model: target.kind.model,
      osVersion: target.kind.osVersion,
      platform: target.platform,
      ...tagField(imageTag),
    });
    const sourceId = target.sourceId ?? running.sourceId;
    if (sourceId !== undefined) {
      this.#failedUntil.set(
        `${target.platform}:${sourceId}`,
        this.options.clock.now() + RETRY_AFTER_FAILURE_MS,
      );
    }
    const callers = operator === undefined ? [] : [operator];
    for (const entry of [...callers, ...this.#joined(running, operator)]) {
      entry.reject(
        new SeedSettleFailedError(
          target.platform,
          entry.spec.model,
          "failed",
          `seed ${entry.spec.model} could not be settled: ${errorMessage(error)}`,
        ),
      );
    }
  }
}

/** why: a device in one of these states has booted; it enters one from `provisioning` or `shutdown`, or is first seen in one. */
const RUNNING: ReadonlySet<VirtualState> = new Set(["ready", "leased"]);
/** why: from these states, entering a running one is no new boot: the device kept running. */
const RUNNING_BEFORE: ReadonlySet<VirtualState | undefined> = new Set([
  "ready",
  "leased",
  "reclaiming",
  "quarantined",
]);

function presentDevices(
  devices: readonly { readonly id: string; readonly state: VirtualState }[],
): Map<string, VirtualState> {
  return new Map(
    devices.filter((device) => device.state !== "deleted").map(({ id, state }) => [id, state]),
  );
}

function settleOptionsOf(target: Target, running: Running) {
  const { capAfterReadyMs } = target;
  return {
    signal: running.controller.signal,
    ...(capAfterReadyMs === undefined ? {} : { capAfterReadyMs }),
  };
}

function isQuickSeed(source: DriverSource): boolean {
  return (
    source.kind === "seed" &&
    source.settled !== true &&
    source.orphan !== true &&
    source.staleReason === undefined &&
    (source.leases ?? 0) > 0
  );
}
