import { EventBus } from "../bus/index.js";
import type { LeaseGrant } from "../core/index.js";
import {
  FakeDriver,
  loadTestRegistry,
  openTestState,
  testComponentWiring,
  testStateOf,
} from "../core/testing.js";
import { type Clock, FakeClock, FakeSystemStats, type TimerHandle } from "../ports/index.js";
import type { StateDatabase } from "../state/index.js";
import type { Random } from "../test-support/model.js";
import { config } from "./test-create-leasing.js";
import { createTestEngine, type TestEngine } from "./testing.js";

const REQUESTERS = ["agent-0", "agent-1", "agent-2"] as const;
const MODELS = ["iPhone 16", "iPhone SE"] as const;
const WAITS = ["no-wait", "wait", 50, 300, 1_500] as const;
const ADVANCES = [1, 20, 60, 150, 400, 1_200, 6_000] as const;
const TURNS = [0, 1, 2, 5] as const;
const DRIVER_STEPS = ["provision", "makeReady", "shutdown", "destroy"] as const;
const MAX_DEVICES = 2;
const LEASE_TTL_MS = 5_000;
const LATENCY_MS = { destroy: 60, makeReady: 200, provision: 100, shutdown: 40 };
const QUARANTINE = {
  maxRetries: 3,
  maxRetryBackoffMs: 800,
  retryBackoffMs: 200,
  retryBackoffMultiplier: 2,
};
const STOP_STEPS = 400;
const DRAIN_ROUNDS = 16;
const STRICT_DRAIN_ROUNDS = 8;

type DriverStep = (typeof DRIVER_STEPS)[number];

const INJECTED = (step: DriverStep): string => `model: ${step} failed`;

/** why: each operation names a requester, never a lease or request id, so a sequence with operations removed still runs. */
export type LeaseOperation = (
  | {
      readonly kind: "request";
      readonly requester: number;
      readonly model: number;
      readonly wait: (typeof WAITS)[number];
    }
  | { readonly kind: "cancel"; readonly requester: number }
  | { readonly kind: "release"; readonly requester: number }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "fail-driver"; readonly step: DriverStep }
  | { readonly kind: "fail-grant-write" }
  | { readonly kind: "stop" }
  | { readonly kind: "kill" }
  | { readonly kind: "start" }
) & {
  /** why: how many microtask turns run before the next operation; absent means until the process is quiet. */
  readonly turns?: number;
};

export function generateLeaseOperation(random: Random): LeaseOperation {
  const turns = random.chance(0.25) ? { turns: random.pick(TURNS) } : {};
  const roll = random.int(100);
  if (roll < 32) {
    return {
      kind: "request",
      model: random.int(MODELS.length),
      requester: random.int(REQUESTERS.length),
      wait: random.pick(WAITS),
      ...turns,
    };
  }
  if (roll < 57) return { kind: "advance", ms: random.pick(ADVANCES), ...turns };
  if (roll < 70) return { kind: "release", requester: random.int(REQUESTERS.length), ...turns };
  if (roll < 80) return { kind: "cancel", requester: random.int(REQUESTERS.length), ...turns };
  if (roll < 86) return { kind: "fail-driver", step: random.pick(DRIVER_STEPS) };
  if (roll < 89) return { kind: "fail-grant-write" };
  if (roll < 92) return { kind: "stop" };
  if (roll < 95) return { kind: "kill" };
  return { kind: "start" };
}

export function describeLeaseOperation(operation: LeaseOperation): string {
  const turns = operation.turns === undefined ? "" : `, then ${String(operation.turns)} turns`;
  switch (operation.kind) {
    case "request": {
      const wait =
        typeof operation.wait === "number"
          ? `timeout ${String(operation.wait)} ms`
          : operation.wait;
      return `${REQUESTERS[operation.requester]!} requests ${MODELS[operation.model]!} (${wait})${turns}`;
    }
    case "cancel":
      return `${REQUESTERS[operation.requester]!} cancels its waiting request${turns}`;
    case "release":
      return `${REQUESTERS[operation.requester]!} releases its lease${turns}`;
    case "advance":
      return `the clock advances ${String(operation.ms)} ms${turns}`;
    case "fail-driver":
      return `the driver's next ${operation.step} fails`;
    case "fail-grant-write":
      return "the next state.db write that stores a lease fails";
    case "stop":
      return "the worker stops";
    case "kill":
      return "the worker is killed";
    case "start":
      return "the worker starts";
  }
}

/** why: a clock whose timers die with the process that armed them, so nothing of a killed worker runs on. */
class ProcessClock implements Clock {
  current: FakeClock;
  constructor(startAt: number) {
    this.current = new FakeClock(startAt);
  }
  now(): number {
    return this.current.now();
  }
  setTimer(delayMs: number, callback: () => void): TimerHandle {
    return this.current.setTimer(delayMs, callback);
  }
  cancel(handle: TimerHandle): void {
    this.current.cancel(handle);
  }
  /** why: a kill: every timer armed so far never fires. */
  dropTimers(): void {
    this.current = new FakeClock(this.current.now());
  }
}

/** why: tells the model the moment a device verb starts, when what the worker shows of its requests can be read. */
class WatchedDriver extends FakeDriver {
  onStep: (step: DriverStep) => void = () => {};
  stepsStarted = 0;
  readonly #started = new Map<DriverStep, number>();

  /** why: the number `failOn` knows the next call of `step` by. */
  nextCall(step: DriverStep): number {
    return (this.#started.get(step) ?? 0) + 1;
  }
  #note(step: DriverStep): void {
    this.#started.set(step, this.nextCall(step));
    this.stepsStarted += 1;
    this.onStep(step);
  }
  override provision(...args: Parameters<FakeDriver["provision"]>) {
    this.#note("provision");
    return super.provision(...args);
  }
  override makeReady(...args: Parameters<FakeDriver["makeReady"]>) {
    this.#note("makeReady");
    return super.makeReady(...args);
  }
  override shutdown(...args: Parameters<FakeDriver["shutdown"]>) {
    this.#note("shutdown");
    return super.shutdown(...args);
  }
  override destroy(...args: Parameters<FakeDriver["destroy"]>) {
    this.#note("destroy");
    return super.destroy(...args);
  }
}

interface TrackedRequest {
  readonly requester: string;
  readonly process: number;
  /** why: how many device verbs the driver had started when the request was made. */
  readonly stepsBefore: number;
  cancel?: "cancelled" | "not-cancellable";
  outcome: "pending" | "granted" | "refused";
  grant?: LeaseGrant;
  error?: string;
}

interface WorkerProcess {
  readonly number: number;
  readonly engine: TestEngine;
  readonly registry: Awaited<ReturnType<typeof loadTestRegistry>>;
}

export interface LeaseModelOptions {
  /**
   * why: the model allows what the worker is known to do wrong today, so it stays green on `main`;
   * strict takes each allowance away, to show the bug from its seed:
   * - a request whose lease write failed waits, beside its ready device, for an unrelated event;
   * - a start fails when the driver's shutdown fails on a device a killed worker left reclaiming;
   * - a release that begins in the turn a stop begins reclaims its device after the stop.
   */
  readonly strict?: boolean | undefined;
  readonly trace?: ((line: string) => void) | undefined;
}

/**
 * why: one worker over a real registry, wait queue and lease lifecycle, with a fake driver and a
 * fake clock. It runs a sequence of operations, checks the invariants after each, then lets
 * every request reach its end and checks that none was lost.
 */
export async function runLeaseSequence(
  operations: readonly LeaseOperation[],
  options: LeaseModelOptions = {},
): Promise<string | undefined> {
  const world = new LeaseWorld(await emptyState(), options.strict === true);
  try {
    await world.start();
    for (const operation of operations) {
      await world.apply(operation);
      options.trace?.(`${describeLeaseOperation(operation)}: ${world.describe()}`);
      const broken = world.violation ?? world.check(operation.turns === undefined);
      if (broken !== undefined) return broken;
    }
    const broken = await world.drain();
    options.trace?.(`at the end: ${world.describe()}`);
    return broken;
  } finally {
    world.close();
  }
}

let sharedState: StateDatabase | undefined;

/** why: opening a state database runs every migration, most of a sequence's cost; one is opened and emptied before each sequence. */
async function emptyState(): Promise<StateDatabase> {
  sharedState ??= await openTestState();
  const { database } = sharedState;
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'schema_versions'")
    .all()
    .map((row) => String(row["name"]));
  sharedState.transaction(() => {
    database.exec("PRAGMA defer_foreign_keys=ON");
    for (const table of tables) database.exec(`DELETE FROM ${table}`);
  });
  return sharedState;
}

class LeaseWorld {
  readonly #clock = new ProcessClock(1_000);
  readonly #driver: WatchedDriver;
  readonly #requests: TrackedRequest[] = [];
  readonly #grantedDevices = new Set<string>();
  #process: WorkerProcess | undefined;
  #processes = 0;
  #failGrantWrite = false;
  #stepsAtStop: number | undefined;
  /** why: a device a killed worker was provisioning, or one whose boot and destroy both failed, is left to the cleanup reaper, which this model does not run. */
  #reaperOwed = false;
  violation: string | undefined;

  readonly #state: StateDatabase;
  readonly #strict: boolean;

  constructor(state: StateDatabase, strict: boolean) {
    this.#strict = strict;
    this.#driver = new WatchedDriver({
      availableOsVersions: ["26.5"],
      clock: this.#clock,
      knownModels: [...MODELS],
      latencyMs: LATENCY_MS,
      platform: "ios",
    });
    this.#driver.onStep = (step) => this.#onDriverStep(step);
    // why: a commit that throws after its rows are written rolls back, as a failed state.db write does.
    this.#state = {
      close: () => {},
      database: state.database,
      transaction: (work) =>
        state.transaction(() => {
          const leasesBefore = this.#leaseRows();
          const result = work();
          if (this.#failGrantWrite && this.#leaseRows() > leasesBefore) {
            this.#failGrantWrite = false;
            throw new Error("model: state.db write failed");
          }
          return result;
        }),
    };
  }

  #leaseRows(): number {
    const row = this.#state.database.prepare("SELECT COUNT(*) AS count FROM leases").get();
    return Number(row?.["count"]);
  }

  close(): void {
    this.#process?.engine.dispose();
    this.#clock.dropTimers();
  }

  async start(): Promise<void> {
    if (this.#process !== undefined) return;
    this.#processes += 1;
    const number = this.#processes;
    const clock = this.#clock;
    const bus = new EventBus(clock);
    let nextId = number * 1_000;
    const registry = await loadTestRegistry({
      clock,
      eventBus: bus,
      idGenerator: { generate: () => `${String(nextId++)}` },
      state: this.#state,
    });
    const base = config({ defaultTtlMs: LEASE_TTL_MS }, false, undefined, {
      quarantine: QUARANTINE,
    });
    const drivers = [this.#driver];
    const wiring = testComponentWiring({ clock, drivers, eventBus: bus, registry });
    const engine = createTestEngine({
      ...wiring,
      clock,
      config: {
        ...base,
        capacity: {
          config: {
            limits: {
              android: { maxDevices: 1, maxRunning: 1 },
              ios: { maxDevices: MAX_DEVICES, maxRunning: MAX_DEVICES },
              maxRunning: MAX_DEVICES + 1,
            },
            ramBudget: { androidBytesPerDevice: 4 * 1024 ** 3, iosBytesPerDevice: 1024 ** 3 },
          },
          strategy: "resource",
        },
      },
      drivers,
      eventBus: bus,
      idGenerator: { generate: () => `request-${String(nextId++)}` },
      registry,
      state: testStateOf(registry),
      systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
    });
    this.#process = { engine, number, registry };
    this.#stepsAtStop = undefined;
    const failure = await this.#runClockUntil("a worker start", engine.convergeRunningCapacity());
    if (failure === undefined) return;
    // why: allowed today (`LeaseModelOptions.strict`): the process exits, and the next start runs the recovery again.
    if (!this.#strict && failure === INJECTED("shutdown")) {
      engine.dispose();
      this.#clock.dropTimers();
      this.#process = undefined;
    } else this.violation ??= `a worker start failed: ${failure}`;
  }

  async apply(operation: LeaseOperation): Promise<void> {
    // why: a kill lands where the process waits on a timer or a driver, so nothing of it runs afterwards; a stop of a quiet worker is the allowance `LeaseModelOptions.strict` names.
    if (operation.kind === "kill" || (operation.kind === "stop" && !this.#strict)) await quiet();
    this.#act(operation);
    if (operation.kind === "stop") await this.#stop();
    if (operation.kind === "start") await this.start();
    if (operation.turns === undefined) await quiet();
    else await flush(operation.turns);
  }

  #act(operation: LeaseOperation): void {
    if (operation.kind === "advance") this.#clock.current.advance(operation.ms);
    else if (operation.kind === "fail-driver") this.#failDriver(operation.step);
    else if (operation.kind === "fail-grant-write") this.#failGrantWrite = true;
    else if (operation.kind === "kill") this.#kill();
    else this.#ask(operation);
  }

  /** why: what a requester asks of the worker; with no worker running there is nobody to ask. */
  #ask(operation: LeaseOperation): void {
    const process = this.#process;
    if (process === undefined) return;
    if (operation.kind === "request") this.#request(process, operation);
    else if (operation.kind === "cancel") this.#cancel(process, REQUESTERS[operation.requester]!);
    else if (operation.kind === "release") {
      const lease = this.#heldLease(REQUESTERS[operation.requester]!);
      if (lease !== undefined) void process.engine.release(lease, "explicit").catch(noop);
    }
  }

  #failDriver(step: DriverStep): void {
    if (step === "destroy") this.#reaperOwed = true;
    this.#driver.failOn(step, this.#driver.nextCall(step), new Error(INJECTED(step)));
  }

  #request(process: WorkerProcess, operation: LeaseOperation & { kind: "request" }): void {
    const requester = REQUESTERS[operation.requester]!;
    const tracked: TrackedRequest = {
      outcome: "pending",
      process: process.number,
      requester,
      stepsBefore: this.#driver.stepsStarted,
    };
    this.#requests.push(tracked);
    const spec = { model: MODELS[operation.model]!, osVersion: "26.5", platform: "ios" as const };
    process.engine
      .request(spec, {
        ownerId: requester,
        requesterId: requester,
        ...(operation.wait === "no-wait" ? { noWait: true } : {}),
        ...(typeof operation.wait === "number" ? { timeoutMs: operation.wait } : {}),
      })
      .then(
        (grant) => {
          tracked.outcome = "granted";
          tracked.grant = grant;
          this.#onGrant(grant);
        },
        (error: unknown) => {
          tracked.outcome = "refused";
          tracked.error = error instanceof Error ? error.constructor.name : String(error);
        },
      );
  }

  #cancel(process: WorkerProcess, requester: string): void {
    // why: the oldest unanswered request is the one the worker holds; a later one of the same requester is refused at admission.
    const target = this.#requests.find(
      (request) =>
        request.requester === requester &&
        request.process === process.number &&
        request.outcome === "pending",
    );
    process.engine.cancelPending(requester).then((answer) => {
      if (target !== undefined && answer !== "not-found") target.cancel = answer;
    }, noop);
  }

  /** why: a cancel that answered `cancelled` ended its request, and one refused as `not-cancellable` was refused for device work. */
  #cancelBroken(process: WorkerProcess): string | undefined {
    for (const request of this.#requests) {
      if (request.process !== process.number || request.cancel === undefined) continue;
      const { cancel } = request;
      delete request.cancel;
      if (cancel === "cancelled" && request.outcome !== "refused") {
        return `a cancel answered cancelled and the request of ${request.requester} is ${request.outcome}`;
      }
      if (cancel === "not-cancellable" && this.#driver.stepsStarted === request.stepsBefore) {
        return `a cancel was refused as not-cancellable for the request of ${request.requester}, which no device work was started for`;
      }
    }
    return undefined;
  }

  #onGrant(grant: LeaseGrant): void {
    const device = grant.device.driverDeviceId;
    if (this.#grantedDevices.has(device)) {
      this.violation ??= `device ${device} was granted a second time, to lease ${grant.lease.id}`;
    }
    this.#grantedDevices.add(device);
  }

  #onDriverStep(step: DriverStep): void {
    if (this.#process === undefined) {
      this.violation ??= `the driver's ${step} was called with no worker running`;
      return;
    }
    if (step !== "provision") return;
    const starting = this.#process.engine
      .waitingRequests()
      .filter((entry) => entry.stage === "starting");
    if (starting.length === 0) {
      this.violation ??= "a device was provisioned while no request was starting one";
    }
  }

  #heldLease(requester: string): string | undefined {
    const live = new Set(this.#liveLeases().map((lease) => lease.id));
    return this.#requests.find(
      (request) =>
        request.requester === requester &&
        request.grant !== undefined &&
        live.has(request.grant.lease.id),
    )?.grant?.lease.id;
  }

  #liveLeases() {
    return this.#process?.registry.snapshot.leases ?? [];
  }

  /** why: a graceful stop in the order the worker's own stop runs. */
  async #stop(): Promise<void> {
    const process = this.#process;
    if (process === undefined) return;
    const { engine } = process;
    engine.core.closeWarmPool();
    const stopped = (async () => {
      await engine.leasing.settle();
      await engine.core.drain();
      await engine.core.shutdownIdle();
      engine.core.dispose();
      engine.leasing.dispose();
      await engine.leasing.settleAcquisitions();
    })();
    const failure = await this.#runClockUntil("a worker stop", stopped);
    if (failure !== undefined) this.violation ??= `a worker stop failed: ${failure}`;
    await quiet();
    this.#abandonRequests(process);
    this.#process = undefined;
    this.#stepsAtStop = this.#driver.stepsStarted;
  }

  #kill(): void {
    const process = this.#process;
    if (process === undefined) return;
    this.#clock.dropTimers();
    this.#reaperOwed = true;
    this.#abandonRequests(process);
    this.#process = undefined;
    this.#stepsAtStop = undefined;
  }

  /** why: a request still waiting when its worker stops or dies ends with that process; the next start stores it as failed. */
  #abandonRequests(process: WorkerProcess): void {
    for (const request of this.#requests) {
      if (request.process !== process.number || request.outcome !== "pending") continue;
      request.outcome = "refused";
      request.error = "worker gone";
    }
  }

  /** why: time passes while a start or a stop waits on the driver. Answers the message it failed with; one that never ends breaks an invariant. */
  async #runClockUntil(what: string, work: Promise<unknown>): Promise<string | undefined> {
    let outcome: "running" | "done" | { readonly failure: string } = "running";
    work.then(
      () => {
        outcome = "done";
      },
      (failure: unknown) => {
        outcome = { failure: failure instanceof Error ? failure.message : String(failure) };
      },
    );
    for (let step = 0; step < STOP_STEPS && outcome === "running"; step += 1) {
      await quiet();
      if (outcome === "running") this.#clock.current.advance(20);
    }
    if (outcome === "running") this.violation ??= `${what} never finished`;
    return typeof outcome === "string"
      ? undefined
      : (outcome as { readonly failure: string }).failure;
  }

  /** why: what a failure report shows after each operation of the shortest sequence. */
  describe(): string {
    const process = this.#process;
    if (process === undefined) return "no worker";
    const { devices, leases } = process.registry.snapshot;
    return [
      `t=${String(this.#clock.now())}`,
      `waiting ${list(process.engine.waitingRequests().map((entry) => `${entry.requesterId} ${entry.stage}`))}`,
      `answered ${list(this.#requests.filter((request) => request.outcome !== "pending").map((request) => `${request.requester} ${request.error ?? request.outcome}`))}`,
      `leases ${list(leases.map((lease) => `${lease.requesterId} on ${lease.deviceId}`))}`,
      `devices ${list(devices.map((device) => `${device.id} ${device.state}`))}`,
    ].join("; ");
  }

  /** why: the invariants that hold at every instant, and with `quiet` the ones that hold once the process has nothing left to run. */
  check(quiet: boolean): string | undefined {
    if (this.#stepsAtStop !== undefined && this.#driver.stepsStarted !== this.#stepsAtStop) {
      return "the driver was called after the worker stopped";
    }
    const process = this.#process;
    if (process === undefined) return undefined;
    const { snapshot } = process.registry;
    return (
      leasesBroken(snapshot) ??
      devicesBroken(snapshot) ??
      this.#queueBroken(process) ??
      (quiet ? this.#answersBroken(process) : undefined)
    );
  }

  #queueBroken(process: WorkerProcess): string | undefined {
    const waiting = process.engine.waitingRequests();
    // why: a waiter taken from the line to start a device keeps its place, so the depth counts it too.
    const queued = waiting.filter((entry) => entry.stage === "queued").length;
    const depth = process.engine.queueDepth;
    if (depth >= queued && depth <= waiting.length) return undefined;
    return `queue depth is ${String(depth)} with ${String(queued)} requests queued and ${String(waiting.length)} waiting`;
  }

  /** why: every request without an answer is one the worker lists as waiting, and every cancel kept its word. */
  #answersBroken(process: WorkerProcess): string | undefined {
    const waiting = process.engine.waitingRequests().length;
    const pending = this.#requests.filter(
      (request) => request.process === process.number && request.outcome === "pending",
    ).length;
    if (pending !== waiting) {
      return `${String(pending)} requests have no answer yet, and the worker lists ${String(waiting)} as waiting`;
    }
    return this.#cancelBroken(process);
  }

  /** why: the stalled-transition watch, which hands a device nothing is provisioning any more to quarantine. */
  #quarantineStalled(process: WorkerProcess): void {
    for (const device of process.registry.snapshot.virtualDevices) {
      if (device.state !== "provisioning") continue;
      void process.engine.core.quarantine
        .enterFromStalledTransition(device.id, "provisioning")
        .catch(noop);
    }
  }

  #atRest(process: WorkerProcess): boolean {
    const busy = process.registry.snapshot.virtualDevices.some(
      (device) =>
        device.state === "provisioning" ||
        device.state === "reclaiming" ||
        device.state === "quarantined",
    );
    return (
      !busy && this.#liveLeases().length === 0 && process.engine.waitingRequests().length === 0
    );
  }

  /** why: with every lease released and time passing, each request still waiting must be answered: none is lost. */
  async drain(): Promise<string | undefined> {
    await this.start();
    // why: a start that failed on a driver failure the sequence left armed has used it up.
    if (this.#process === undefined) await this.start();
    const process = this.#process;
    if (process === undefined) return this.violation ?? "the worker could not start";
    const rounds = this.#strict ? STRICT_DRAIN_ROUNDS : DRAIN_ROUNDS;
    for (let round = 0; round < rounds; round += 1) {
      await this.#drainRound(process, round);
      const broken = this.violation ?? this.check(true);
      if (broken !== undefined) return broken;
      if (this.#atRest(process)) break;
    }
    return this.#endBroken(process);
  }

  async #drainRound(process: WorkerProcess, round: number): Promise<void> {
    for (const lease of this.#liveLeases()) {
      void process.engine.release(lease.id, "explicit").catch(noop);
    }
    if (this.#reaperOwed) this.#quarantineStalled(process);
    // why: the unrelated event the first allowance of `LeaseModelOptions.strict` waits for.
    if (!this.#strict && round >= STRICT_DRAIN_ROUNDS)
      process.engine.leasing.corePorts.notifyAvailability();
    await quiet();
    for (let step = 0; step < 10; step += 1) {
      this.#clock.current.advance(round < STRICT_DRAIN_ROUNDS ? 100 : 1_000);
      await quiet();
    }
  }

  #endBroken(process: WorkerProcess): string | undefined {
    const lost = this.#requests.find((request) => request.outcome === "pending");
    if (lost !== undefined) {
      return `the request of ${lost.requester} was never answered, with every lease released`;
    }
    if (this.#liveLeases().length > 0) return "a lease outlived its release";
    const stuck = process.registry.snapshot.virtualDevices.find(
      (device) =>
        device.state === "reclaiming" || (device.state === "provisioning" && !this.#reaperOwed),
    );
    if (stuck === undefined) return undefined;
    return `device ${stuck.id} stayed ${stuck.state} with nothing left to run`;
  }
}

type Snapshot = WorkerProcess["registry"]["snapshot"];

function leasesBroken(snapshot: Snapshot): string | undefined {
  const { devices, leases } = snapshot;
  if (new Set(leases.map((lease) => lease.deviceId)).size !== leases.length) {
    return "one device is leased twice";
  }
  if (new Set(leases.map((lease) => lease.requesterId)).size !== leases.length) {
    return "one requester holds two leases";
  }
  for (const lease of leases) {
    const state = devices.find((candidate) => candidate.id === lease.deviceId)?.state;
    if (state !== "leased") return `lease ${lease.id} is on a device in state ${String(state)}`;
  }
  return undefined;
}

function devicesBroken(snapshot: Snapshot): string | undefined {
  const leased = snapshot.devices.filter((device) => device.state === "leased").length;
  if (leased !== snapshot.leases.length) return "a device is leased with no lease";
  const kept = snapshot.virtualDevices.filter((device) => device.state !== "deleted").length;
  if (kept <= MAX_DEVICES) return undefined;
  return `${String(kept)} devices exist, over the limit of ${String(MAX_DEVICES)}`;
}

function noop(): void {}

function list(items: readonly string[]): string {
  return items.length === 0 ? "none" : items.join(", ");
}

/** why: one turn of the event loop: every microtask the process had queued has run by then. */
function quiet(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function flush(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}
