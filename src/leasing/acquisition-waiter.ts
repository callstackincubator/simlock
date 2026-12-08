import { type EventMap } from "../bus/index.js";
import { type DeviceClass, type Driver, type VirtualSpec } from "../driver-api/index.js";
import { type DeviceRequirement, type LeaseTiming } from "../core/domain/index.js";
import { type AcquisitionPlan, type WaitingReason } from "./acquisition-planner.js";
import { type Waiter } from "./wait-queue.js";

export interface AcquisitionWaiter extends Waiter {
  failures: number;
  classOf?: ((model: string) => DeviceClass | undefined) | undefined;
  requirement?: DeviceRequirement | undefined;
  spec?: VirtualSpec;
  /** why: a run release marked this booting request; the grant it gets is ended at once. */
  releaseAtGrant?: true;
  timing: LeaseTiming;
}

export type GrantingPlanKind =
  | "grant-ready"
  | "grant-physical"
  | "boot-shutdown"
  | "reboot-ready"
  | "confirm-ready"
  | "name-ready"
  | "provision";

export const GRANT_SOURCE: Readonly<Record<GrantingPlanKind, EventMap["lease.granted"]["source"]>> =
  {
    "boot-shutdown": "booted",
    "grant-physical": "warm",
    "grant-ready": "warm",
    provision: "provisioned",
    "reboot-ready": "booted",
    "confirm-ready": "warm",
    "name-ready": "warm",
  };

export type OperationPlan = Exclude<
  AcquisitionPlan,
  { readonly kind: "grant-ready" | "grant-physical" | "wait" | "no-capacity" }
>;

export const noTiming: LeaseTiming = {
  estimatedBootMs: 0,
  estimatedProvisionMs: 0,
  estimatedReclaimMs: 0,
  estimatedReadyMs: 0,
};

/**
 * why: a boot that keeps services on by an `except` list, or by a need the worker turns off (ADR 0105 §4), sends a ready device through the claimed reboot, and a failure of it counts toward the one retry (ADR 0066 §3, ADR 0105 §4); every other ready device is granted as it is, and every other boot is a plain slim boot.
 */
export function bootKeepsServices(
  waiter: AcquisitionWaiter,
  driver: Pick<Driver, "slimTurnsOff">,
): boolean {
  if (exceptOption(waiter).except !== undefined) return true;
  const { needs } = needsOption(waiter);
  return needs !== undefined && driver.slimTurnsOff?.(needs) === true;
}

/** why: a request's `except` reaches the driver and the device only when the resolved spec is slim; on a runtime that cannot be slimmed the lease is granted full with no `except` (ADR 0066 §1). */
export function exceptOption(waiter: AcquisitionWaiter): { readonly except?: readonly string[] } {
  const except = waiter.request.except;
  return except === undefined || waiter.spec?.mode !== "slim" ? {} : { except };
}

/** why: a request's `needs` reach the driver only when the resolved spec is slim (ADR 0105 §1); the device reports them whatever its mode, which the grant reads from the request. */
export function needsOption(waiter: AcquisitionWaiter): { readonly needs?: readonly string[] } {
  const needs = waiter.request.needs;
  return needs === undefined || waiter.spec?.mode !== "slim" ? {} : { needs };
}

/** why: a request's label goes to the driver's boot only when it has one, so an unlabelled lease passes no key. */
export function labelOption(waiter: AcquisitionWaiter): { readonly label?: string } {
  const label = waiter.options.label;
  return label === undefined ? {} : { label };
}

/**
 * why: a plan handed out the capacity or device claim its operation needs; dropping the plan has
 * to give it back, or the resource stays held with nobody left to release it.
 */
export function releasePlanResources(plan: OperationPlan): void {
  if (plan.kind === "provision") plan.reservation.release();
  else if (plan.kind === "boot-shutdown") {
    plan.capacityReservation.release();
    plan.claim.release();
  } else plan.claim.release();
}

export function blockedReason(plan: AcquisitionPlan): WaitingReason {
  return "reason" in plan ? plan.reason : "no-free-physical";
}

export function operationPlan(plan: AcquisitionPlan): OperationPlan | undefined {
  return plan.kind === "grant-ready" ||
    plan.kind === "grant-physical" ||
    plan.kind === "wait" ||
    plan.kind === "no-capacity"
    ? undefined
    : plan;
}
