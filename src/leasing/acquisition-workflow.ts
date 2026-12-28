import { BootTimeoutError, type PhysicalDevice, type VirtualDevice } from "../driver-api/index.js";
import { type CapacityReservation } from "../core/capacity/index.js";
import { type DeviceOperationClaim, type ReadyDeviceHandoff } from "../core/index.js";
import { ComponentBeingRemovedError, UnknownBaselineError } from "../core/errors/index.js";
import { exactRequirement, fitsPhysical, type PhysicalRequest } from "../core/domain/index.js";
import { readPhysicalPresence } from "../core/presence/index.js";
import type { Logger } from "../ports/logging/index.js";
import { type AcquisitionAdmission } from "./acquisition-admission.js";
import {
  DaemonUpdatingError,
  NukeCancelledError,
  PhysicalCapabilityMissingError,
  PhysicalUnknownModelError,
  ProvisionFailedError,
} from "./errors/index.js";
import { type AcquisitionGates } from "./acquisition-gates.js";
import {
  type AcquisitionPlan,
  type PhysicalPlanInput,
  type WaitingReason,
} from "./acquisition-planner.js";
import { type LeaseAcquisitionCoordinatorOptions } from "./acquisition-ports.js";
import { physicalRequestOf } from "./acquisition-requests.js";
import { baselineSpec } from "./acquisition-spec-resolver.js";
import { estimatedBootTiming, estimatedTiming, grantReadyTiming } from "./acquisition-timing.js";
import {
  type AcquisitionWaiter,
  blockedReason,
  exceptOption,
  needsOption,
  labelOption,
  type GrantingPlanKind,
  type OperationPlan,
  operationPlan,
  bootKeepsServices,
  releasePlanResources,
} from "./acquisition-waiter.js";
import { lineOf } from "./wait-queue.js";
import { type WaiterOutcomes } from "./waiter-outcomes.js";

export type AcquisitionWorkflowOptions = Pick<
  LeaseAcquisitionCoordinatorOptions,
  | "baselines"
  | "claims"
  | "decisions"
  | "drivers"
  | "lifecycle"
  | "planner"
  | "provisioner"
  | "queue"
  | "quarantine"
  | "registry"
  | "warmPoolEnabled"
> & {
  readonly admission: AcquisitionAdmission;
  readonly gates: AcquisitionGates;
  readonly log: Logger;
  readonly outcomes: WaiterOutcomes;
};

/** why: the log text, step names and grant kind of the two ways a ready device is prepared under a `boot` claim, so `rebootReady` picks one set once. */
const REBOOT_STEP = {
  noun: "Reboot",
  logMessage: "rebooting a warm device for a waiter failed",
  failedStep: "reboot",
  grantStep: "reboot-ready",
} as const satisfies Record<string, string> & { grantStep: GrantingPlanKind };
const CONFIRM_STEP = {
  noun: "Confirmation",
  logMessage: "confirming a warm device for a waiter failed",
  failedStep: "confirm",
  grantStep: "confirm-ready",
} as const satisfies Record<string, string> & { grantStep: GrantingPlanKind };

/** why: the lease workflows that drive a waiter from plan to grant, one claimed device step at a time; they reach the outcomes, gates and admission through the options, and own only the in-flight sets. */
export class AcquisitionWorkflow {
  readonly #activeWorkflows = new Set<Promise<void>>();
  readonly #driving = new WeakSet<AcquisitionWaiter>();
  readonly #planAgain = new WeakSet<AcquisitionWaiter>();

  constructor(private readonly options: AcquisitionWorkflowOptions) {}

  async waitForWorkflows(): Promise<void> {
    while (this.#activeWorkflows.size > 0) {
      await Promise.allSettled(this.#activeWorkflows);
    }
  }

  // why: every waiter passes `#nextPlan` before a provision starts, in whatever state `markNew` or `#defer` left it, so the update hold refuses here (#825 Decisions).
  refuseUnderHold(waiter: AcquisitionWaiter): boolean {
    if (!this.options.gates.updateHold) return false;
    if (this.options.queue.reject(waiter, new DaemonUpdatingError())) {
      this.options.admission.refuseForUpdate(waiter.id, waiter.request, waiter.options);
    }
    return true;
  }

  async drive(waiter: AcquisitionWaiter): Promise<void> {
    if (this.#driving.has(waiter)) return;
    this.#driving.add(waiter);
    try {
      if (waiter.request.physical === true) {
        await this.drivePhysical(waiter);
        return;
      }
      const action = await this.options.decisions.run(async () => this.decide(waiter));
      await this.perform(waiter, action);
    } finally {
      this.#driving.delete(waiter);
      // why: the wake inside the drive that discarded a superseded copy found the waiter still driving, so nothing else would plan it again.
      if (this.#planAgain.delete(waiter)) this.wakeQueue();
    }
  }

  async drivePhysical(waiter: AcquisitionWaiter): Promise<void> {
    const absent = new Set<string>();
    for (;;) {
      const plan = await this.options.decisions.run(async () =>
        this.decidePhysical(waiter, absent),
      );
      if (plan === undefined) return;
      if (!(await this.grantPhysical(waiter, plan, absent))) return;
    }
  }

  decidePhysical(
    waiter: AcquisitionWaiter,
    absent: ReadonlySet<string>,
  ): Extract<AcquisitionPlan, { readonly kind: "grant-physical" }> | undefined {
    const { deviceTags = [] } = waiter.options;
    const request = physicalRequestOf(waiter.request, deviceTags);
    const enrolled = this.options.registry.snapshot.devices;
    const fits = (candidate: PhysicalRequest) =>
      enrolled.some(
        (device) =>
          device.physical && device.state !== "deleted" && fitsPhysical(device, candidate),
      );
    if (!fits(physicalRequestOf(waiter.request))) {
      this.options.outcomes.reject(
        waiter,
        new PhysicalUnknownModelError(request),
        "unresolvable-spec",
      );
      return undefined;
    }
    if (!fits(request)) {
      this.options.outcomes.reject(
        waiter,
        new PhysicalCapabilityMissingError(deviceTags),
        "unresolvable-spec",
      );
      return undefined;
    }
    const plan = this.options.planner.planPhysical({
      absent,
      heldByOlder: this.heldByOlder(waiter),
      noWait: waiter.options.noWait ?? false,
      owner: waiter.id,
      request,
      snapshot: this.options.registry.snapshot,
    });
    if (plan.kind !== "grant-physical") {
      this.options.outcomes.defer(waiter, blockedReason(plan));
      return undefined;
    }
    if (!this.options.queue.markProcessing(waiter)) {
      plan.claim.release();
      return undefined;
    }
    return plan;
  }

  heldByOlder(waiter: AcquisitionWaiter): PhysicalPlanInput["heldByOlder"] {
    const older: PhysicalRequest[] = [];
    for (const other of this.options.queue.pending()) {
      if (other === waiter) break;
      if (lineOf(other.request) === "physical" && other.state === "queued") {
        older.push(physicalRequestOf(other.request, other.options.deviceTags));
      }
    }
    return (device: PhysicalDevice) => older.some((request) => fitsPhysical(device, request));
  }

  async grantPhysical(
    waiter: AcquisitionWaiter,
    plan: Extract<AcquisitionPlan, { readonly kind: "grant-physical" }>,
    absent: Set<string>,
  ): Promise<boolean> {
    const { claim, device } = plan;
    let present = false;
    try {
      const reads = await readPhysicalPresence(this.options.drivers.get(device.spec.platform), [
        device,
      ]);
      present = reads.get(device.driverDeviceId) === true;
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "reading a physical device's presence failed",
        waiter,
        device,
        "presence",
        error,
      );
    }
    let replan = false;
    let retagged = false;
    await this.options.decisions.run(async () => {
      try {
        if (!this.options.queue.markProcessing(waiter)) return;
        const current = this.options.registry.snapshot.devices.find(
          (candidate) => candidate.id === device.id,
        );
        if (!present || !this.options.claims.isActive(claim) || current?.state !== "ready") {
          absent.add(device.id);
          replan = true;
          return;
        }
        // why: a changed tag set is not an absent phone; it stays a candidate for this waiter's replan, and the others it was held from plan again once the claim is released.
        if (!fitsPhysical(current, physicalRequestOf(waiter.request, waiter.options.deviceTags))) {
          replan = true;
          retagged = true;
          return;
        }
        await this.options.outcomes.grant(waiter, current, plan.kind);
      } catch (error: unknown) {
        this.options.outcomes.logFailure(
          "granting a physical device failed",
          waiter,
          device,
          "grant",
          error,
        );
        this.options.outcomes.defer(waiter, "no-free-physical");
      } finally {
        claim.release();
      }
    });
    if (!replan || retagged) this.wakeQueue();
    return replan;
  }

  async perform(waiter: AcquisitionWaiter, action: OperationPlan | undefined): Promise<void> {
    if (action === undefined) return;
    if (action.kind === "provision") {
      const spec = waiter.spec;
      if (spec === undefined) {
        action.reservation.release();
        return;
      }
      waiter.timing = estimatedTiming(this.options.drivers.get(spec.platform), spec);
      await this.#provision(waiter, action.reservation);
      return;
    }
    if (action.kind === "boot-shutdown") {
      waiter.timing = await estimatedBootTiming(
        this.options.drivers.get(action.device.spec.platform),
        action.device,
      );
      await this.bootShutdown(waiter, action.device, action.capacityReservation, action.claim);
      return;
    }
    if (action.kind === "reboot-ready") {
      waiter.timing = await estimatedBootTiming(
        this.options.drivers.get(action.device.spec.platform),
        action.device,
      );
      await this.rebootReady(waiter, action.device, action.claim, true);
      return;
    }
    if (action.kind === "confirm-ready") {
      waiter.timing = grantReadyTiming(
        this.options.drivers.get(action.device.spec.platform),
        action.device.spec,
      );
      await this.rebootReady(waiter, action.device, action.claim, false);
      return;
    }
    if (action.kind === "name-ready") {
      waiter.timing = grantReadyTiming(
        this.options.drivers.get(action.device.spec.platform),
        action.device.spec,
      );
      await this.nameReady(waiter, action.device, action.claim);
      return;
    }
    if (action.kind === "evict-running") {
      await this.evictRunning(waiter, action.device, action.claim, action.reason);
      return;
    }
    await this.evictManaged(waiter, action.device, action.claim, action.reason);
  }

  async #provision(waiter: AcquisitionWaiter, reservation: CapacityReservation): Promise<void> {
    const spec = waiter.spec;
    if (spec === undefined) {
      reservation.release();
      return;
    }
    let handoff: ReadyDeviceHandoff;
    try {
      handoff = await this.options.provisioner.provision(spec, {
        claim: { kind: "boot", owner: waiter.id },
        ...exceptOption(waiter),
        ...needsOption(waiter),
        ...labelOption(waiter),
        onProgress: (progress) => this.options.queue.notifyProgress(waiter, progress),
        reservation,
      });
    } catch (error: unknown) {
      if (
        error instanceof BootTimeoutError &&
        !bootKeepsServices(waiter, this.options.drivers.get(spec.platform))
      ) {
        await this.options.decisions.run(async () => {
          if (waiter.state !== "rejected")
            this.options.outcomes.reject(waiter, error, "boot-timeout");
        });
        this.wakeQueue();
        return;
      }
      // why: a component being removed (ADR 0010 §8) or a baseline removed since the request resolved it will not come back, so no device is created and the request ends as `RUNTIME_MISSING` or `UNKNOWN_BASELINE` rather than retrying.
      if (error instanceof ComponentBeingRemovedError || error instanceof UnknownBaselineError) {
        await this.options.decisions.run(async () => {
          if (waiter.state !== "rejected")
            this.options.outcomes.reject(waiter, error, "unresolvable-spec");
        });
        this.wakeQueue();
        return;
      }
      await this.countFailure(waiter, error);
      return;
    }
    await this.grantHandoff(waiter, handoff, "provision");
  }

  async decide(waiter: AcquisitionWaiter): Promise<OperationPlan | undefined> {
    if (this.options.gates.admissionClosed && waiter.state !== "rejected") {
      this.options.outcomes.reject(waiter, new NukeCancelledError(), "killed");
      return undefined;
    }
    if (this.options.gates.stopPlanning) return undefined;
    const plan = this.nextPlan(waiter);
    if (plan === undefined) return undefined;
    if (plan.kind === "grant-ready") return this.decideGrantReady(waiter, plan);
    const operation = operationPlan(plan);
    if (operation === undefined) {
      this.options.outcomes.defer(waiter, blockedReason(plan));
      return undefined;
    }
    if (this.refusedByStop(operation)) {
      releasePlanResources(operation);
      return undefined;
    }
    // why: a refusal means the queue has just rejected this waiter at its deadline, so the device
    // work this plan stands for would run for a requester who was already answered. The plan holds
    // a capacity reservation or a device claim, so it gives those back here rather than at a
    // performer that will never be reached.
    if (!this.options.queue.markProcessing(waiter)) {
      releasePlanResources(operation);
      return undefined;
    }
    return operation;
  }

  /** why: after the stop closes creations, a plan that makes or evicts a device starts nothing, and the plan gives its reservation or claim back. */
  private refusedByStop(operation: { readonly kind: string }): boolean {
    return (
      this.options.gates.stopCreations &&
      (operation.kind === "provision" ||
        operation.kind === "evict-running" ||
        operation.kind === "evict-managed")
    );
  }

  async decideGrantReady(
    waiter: AcquisitionWaiter,
    plan: Extract<AcquisitionPlan, { kind: "grant-ready" }>,
  ): Promise<undefined> {
    waiter.timing = grantReadyTiming(
      this.options.drivers.get(plan.device.spec.platform),
      plan.device.spec,
    );
    // why: the queue's own rule is that a timeout firing mid-attempt does not reject
    // (`wait-queue.ts`), and it tells an attempt is in flight only from `processing`. Without
    // this mark the waiter is still `queued` while the lease is written, so a timeout that
    // falls due in that window rejects the caller over a lease that is being stored.
    if (!this.options.queue.markProcessing(waiter)) return undefined;
    try {
      await this.options.outcomes.grant(waiter, plan.device, plan.kind);
      // why: the next request in line may already have a ready device waiting for it, and no
      // other event will wake it.
      this.wakeQueue();
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "granting a ready device failed",
        waiter,
        plan.device,
        "grant",
        error,
      );
      this.options.outcomes.defer(waiter, "waiting-for-device");
    }
    return undefined;
  }

  nextPlan(waiter: AcquisitionWaiter): AcquisitionPlan | undefined {
    if (waiter.state === "rejected" || waiter.state === "granted" || waiter.spec === undefined) {
      return undefined;
    }

    if (this.refuseUnderHold(waiter)) return undefined;
    this.followBaseline(waiter);
    if (this.isBehindLine(waiter)) {
      const reason = "behind-earlier-request";
      return waiter.options.noWait ? { kind: "no-capacity", reason } : { kind: "wait", reason };
    }
    return this.options.planner.plan({
      noWait: waiter.options.noWait ?? false,
      owner: waiter.id,
      snapshot: this.options.registry.snapshot,
      spec: waiter.spec,
      requirement: waiter.requirement,
      classOf: waiter.classOf,
      isSuperseded: (device) => this.isSuperseded(device),
      rebootReady: bootKeepsServices(waiter, this.options.drivers.get(waiter.spec.platform)),
      confirmReady: this.options.drivers.get(waiter.spec.platform).confirmReadyBeforeGrant === true,
      nameReady:
        waiter.options.label !== undefined &&
        this.options.drivers.get(waiter.spec.platform).nameForLease !== undefined,
    });
  }

  /** why: with the pool on a request behind the head waits, unless its priority puts it ahead of the head (ADR 0129), where nothing else would wake it; a `noWait` request never overtakes a waiting one, pool or not, so a gateway's dispatch does not jump a worker's local line (ADR 0101 §3). */
  isBehindLine(waiter: AcquisitionWaiter): boolean {
    const head = this.options.queue.head;
    if (head === undefined || head === waiter) return false;
    if (waiter.options.noWait === true) return true;
    return (
      this.options.warmPoolEnabled && (waiter.options.priority ?? 0) <= (head.options.priority ?? 0)
    );
  }

  /** why: a save between two decisions makes the baseline's newest version the one a waiting request gets (ADR 0061 §5), so each decision plans against the version current at that moment. */
  followBaseline(waiter: AcquisitionWaiter): void {
    const named = waiter.spec?.baseline;
    if (named === undefined) return;
    const current = this.options.baselines.current(named.name);
    if (current === undefined || current.version === named.version) return;
    waiter.spec = baselineSpec(current);
    waiter.requirement = exactRequirement(waiter.spec);
  }

  async evictRunning(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    claim: DeviceOperationClaim,
    reason: WaitingReason,
  ): Promise<void> {
    try {
      const shutdown = await this.options.lifecycle.shutdown(
        device,
        "warm-pool-active-demand",
        "eviction",
        claim,
      );
      if (shutdown === undefined)
        throw new Error(`Eviction target is no longer safe: ${device.id}`);
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "shutting down an eviction target failed",
        waiter,
        device,
        "shutdown",
        error,
      );
      await this.options.decisions.run(async () => {
        claim.release();
        this.options.outcomes.defer(waiter, reason);
      });
      return;
    }
    await this.continueAfterEviction(waiter, claim);
  }

  async evictManaged(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    claim: DeviceOperationClaim,
    reason: WaitingReason,
  ): Promise<void> {
    try {
      const deleted = await this.options.lifecycle.dispose(
        device,
        "warm-pool-active-demand",
        "eviction",
        claim,
      );
      if (deleted === undefined) throw new Error(`Eviction target is no longer safe: ${device.id}`);
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "deleting an eviction target failed",
        waiter,
        device,
        "delete",
        error,
      );
      await this.options.decisions.run(async () => {
        claim.release();
        this.options.outcomes.defer(waiter, reason);
      });
      return;
    }
    await this.continueAfterEviction(waiter, claim);
  }

  async continueAfterEviction(
    waiter: AcquisitionWaiter,
    claim: DeviceOperationClaim,
  ): Promise<void> {
    const next = await this.options.decisions.run(async () => {
      claim.release();
      this.options.queue.markNew(waiter);
      return this.decide(waiter);
    });
    await this.perform(waiter, next);
  }

  async rebootReady(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    claim: DeviceOperationClaim,
    restart: boolean,
  ): Promise<void> {
    let handoff: ReadyDeviceHandoff;
    const step = restart ? REBOOT_STEP : CONFIRM_STEP;
    try {
      // why: a confirmation only probes the emulator and starts nothing, so only a restart is a boot the caller waits on.
      if (restart) {
        this.options.queue.notifyProgress(waiter, {
          stage: "booting",
          etaMs: waiter.timing.estimatedBootMs,
        });
      }
      const except = exceptOption(waiter).except ?? [];
      const ready = await this.options.lifecycle.rebootForLease(
        device,
        claim,
        except,
        waiter.options.label,
        restart,
        needsOption(waiter).needs,
      );
      if (ready === undefined) {
        throw new Error(`${step.noun} target is no longer safe: ${device.id}`);
      }
      handoff = ready;
    } catch (error: unknown) {
      this.options.outcomes.logFailure(step.logMessage, waiter, device, step.failedStep, error);
      const retired = await this.destroyFailedBoot(
        waiter,
        device,
        "shutdown",
        restart ? "boot" : "be confirmed",
      );
      // why: a confirmation that fails provisioned nothing for the request, and each failure that retires its device ends the plans, so it does not count toward `PROVISION_FAILED`; a reboot counts (ADR 0066 §3), and so does a confirmation whose device stayed `ready` (a failed registry write), which would be confirmed again forever.
      await (restart || !retired ? this.countFailure(waiter, error) : this.planAgain(waiter));
      return;
    }
    await this.grantHandoff(waiter, handoff, step.grantStep);
  }

  /** why: a rename is cosmetic, so a failure of it is logged and the lease is granted as it is. */
  async nameReady(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    claim: DeviceOperationClaim,
  ): Promise<void> {
    const named = await this.options.lifecycle.nameForLease(device, claim, waiter.options.label!);
    if (named === undefined) {
      await this.planAgain(waiter);
      return;
    }
    if (named.failure !== undefined) {
      this.options.outcomes.logFailure(
        "naming a warm device for a waiter failed",
        waiter,
        device,
        "name",
        named.failure,
      );
    }
    await this.grantHandoff(waiter, named.handoff, "name-ready");
  }

  /**
   * why: a device that failed to boot is destroyed, or quarantined when the destroy fails too, before the waiter's slot is freed (see below).
   * `false` when it was neither: `destroy` answers `undefined` for a record that is no longer in a destroyable state.
   */
  async destroyFailedBoot(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    state: VirtualDevice["state"],
    failedAt: "boot" | "be confirmed" = "boot",
  ): Promise<boolean> {
    let destroyed = true;
    let retired = false;
    try {
      retired =
        (await this.options.lifecycle.destroy(device, "lease-engine", "cleanup")) !== undefined;
    } catch (destroyError: unknown) {
      this.options.outcomes.logFailure(
        `destroying a device that failed to ${failedAt} failed`,
        waiter,
        device,
        "destroy",
        destroyError,
      );
      destroyed = false;
    }
    // why: a device the destroy could not retire may still be running, so it is handed to
    // quarantine before the waiter's reservation is freed: `quarantined` is the one state that
    // retries it, keeps it out of every plan and still counts it as running. Freeing the slot
    // first would leave a window where the next planner boots a device that may be running.
    if (!destroyed) {
      try {
        const quarantined = await this.options.quarantine.enterFromStalledTransition(
          device.id,
          state,
        );
        retired = quarantined;
        if (!quarantined) {
          this.options.log.warn(
            "a device that failed to be destroyed was not quarantined: something else owns it now",
            { deviceId: device.id, requesterId: waiter.options.requesterId, step: "quarantine" },
          );
        }
      } catch (quarantineError: unknown) {
        this.options.outcomes.logFailure(
          `quarantining a device that failed to ${failedAt} and to be destroyed failed`,
          waiter,
          device,
          "quarantine",
          quarantineError,
        );
      }
    }
    return retired;
  }

  async planAgain(waiter: AcquisitionWaiter): Promise<void> {
    const retry = await this.options.decisions.run(async () => {
      if (waiter.state === "rejected") return false;
      this.options.queue.markNew(waiter);
      return true;
    });
    if (retry) {
      this.#driving.delete(waiter);
      await this.drive(waiter);
    } else {
      this.wakeQueue();
    }
  }

  /**
   * why: a failed boot of an except lease counts like a failed provision (ADR 0066 §3): the first
   * plans again, the second rejects `PROVISION_FAILED`, one count for provision, boot and reboot.
   */
  async countFailure(waiter: AcquisitionWaiter, error: unknown): Promise<void> {
    const retry = await this.options.decisions.run(async () => {
      if (waiter.state === "rejected") return false;
      waiter.failures += 1;
      if (waiter.failures === 1) {
        this.options.queue.markNew(waiter);
        return true;
      }
      // why: ADR 0021 §1 declines a probe instead of rejecting it, and its caller (the gateway) reads the code.
      this.options.outcomes.reject(
        waiter,
        new ProvisionFailedError(error),
        waiter.options.fleetRequestId === undefined ? "unresolvable-spec" : "no-wait",
      );
      return false;
    });
    if (retry) {
      this.#driving.delete(waiter);
      await this.drive(waiter);
    } else {
      this.wakeQueue();
    }
  }

  async bootShutdown(
    waiter: AcquisitionWaiter,
    device: VirtualDevice,
    capacityReservation: CapacityReservation,
    claim: DeviceOperationClaim,
  ): Promise<void> {
    let handoff: ReadyDeviceHandoff;
    try {
      this.options.queue.notifyProgress(waiter, {
        stage: "booting",
        etaMs: waiter.timing.estimatedBootMs,
      });
      const ready = await this.options.lifecycle.bootForLease(
        device,
        claim,
        exceptOption(waiter).except,
        waiter.options.label,
        needsOption(waiter).needs,
      );
      if (ready === undefined) throw new Error(`Boot target is no longer safe: ${device.id}`);
      handoff = ready;
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "booting a shut-down device for a waiter failed",
        waiter,
        device,
        "boot",
        error,
      );
      await this.destroyFailedBoot(waiter, device, device.state);
      if (bootKeepsServices(waiter, this.options.drivers.get(device.spec.platform))) {
        await this.options.decisions.run(() => capacityReservation.release());
        await this.countFailure(waiter, error);
        return;
      }
      await this.options.decisions.run(async () => {
        capacityReservation.release();
        if (waiter.state !== "rejected") {
          this.options.outcomes.reject(
            waiter,
            BootTimeoutError.from(device.id, error),
            "boot-timeout",
          );
        }
      });
      this.wakeQueue();
      return;
    }
    await this.grantHandoff(waiter, handoff, "boot-shutdown", capacityReservation);
  }

  /**
   * why: Wakes the queue after a grant as well as after a waiter that was rejected meanwhile: a
   * request that planned while this device was still being readied may have queued only
   * because this waiter held the head of the queue or because the capacity reservation
   * released here still counted.
   */
  async grantHandoff(
    waiter: AcquisitionWaiter,
    handoff: ReadyDeviceHandoff,
    kind: GrantingPlanKind,
    capacityReservation?: CapacityReservation,
  ): Promise<void> {
    let superseded = false;
    await this.options.decisions.run(async () => {
      try {
        if (waiter.state === "rejected") return;
        if (this.isSuperseded(handoff.device)) {
          superseded = true;
          return;
        }
        await this.options.outcomes.grant(waiter, handoff.device, kind);
      } catch (error: unknown) {
        // why: a grant that failed to store leaves no lease behind (`#commit` mutates memory
        // only after the file write), so the waiter is re-queued for a fresh grant like every
        // sibling step; without this catch the error dies in `#track` and the waiter is never
        // planned again -- no timer, no wake, and its request stays open for the process.
        this.options.outcomes.logFailure(
          kind === "provision"
            ? "granting a provisioned device failed"
            : "granting a booted device failed",
          waiter,
          handoff.device,
          "grant",
          error,
        );
        this.options.outcomes.defer(waiter, "waiting-for-device");
      } finally {
        capacityReservation?.release();
        handoff.claim.release();
      }
    });
    if (superseded) await this.discardSuperseded(waiter, handoff);
    this.wakeQueue();
  }

  /** why: a copy of a version that a save replaced while it was being made is never granted. */
  isSuperseded(device: VirtualDevice): boolean {
    return this.options.baselines.isSuperseded(device);
  }

  /** why: the superseded copy is deleted outside the gate, and its waiter plans again against the newest version. */
  async discardSuperseded(waiter: AcquisitionWaiter, handoff: ReadyDeviceHandoff): Promise<void> {
    try {
      await this.options.lifecycle.dispose(handoff.device, "baseline-replaced", "cleanup");
    } catch (error: unknown) {
      this.options.outcomes.logFailure(
        "deleting a copy of a replaced baseline failed",
        waiter,
        handoff.device,
        "delete",
        error,
      );
    }
    await this.options.decisions.run(() =>
      this.options.outcomes.defer(waiter, "waiting-for-device"),
    );
    this.#planAgain.add(waiter);
  }

  /** why: with the pool on only the head of the virtual line plans; with it off every queued virtual request does, in line order, and `decisions.run` serves the drives in the order made (ADR 0101 §3). */
  nextToPlan(): readonly AcquisitionWaiter[] {
    if (this.options.warmPoolEnabled) {
      const head = this.options.queue.head as AcquisitionWaiter | undefined;
      return head !== undefined && head.state === "queued" ? [head] : [];
    }
    return (this.options.queue.pending() as readonly AcquisitionWaiter[]).filter(
      (waiter) => lineOf(waiter.request) === "virtual" && waiter.state === "queued",
    );
  }

  wakeQueue(): void {
    void this.options.decisions.run(async () => {
      for (const next of this.nextToPlan()) this.track(this.drive(next));
      for (const waiter of this.options.queue.pending() as readonly AcquisitionWaiter[]) {
        if (lineOf(waiter.request) === "physical") {
          this.track(this.drive(waiter));
        }
      }
    });
  }

  track(workflow: Promise<void>): void {
    this.#activeWorkflows.add(workflow);
    void workflow.then(
      () => this.#activeWorkflows.delete(workflow),
      () => this.#activeWorkflows.delete(workflow),
    );
  }
}
