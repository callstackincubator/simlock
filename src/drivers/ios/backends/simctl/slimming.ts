import { BadDeviceRequestError } from "../../../../driver-api/index.js";

/** why: how a simulator booted after a slimming write came up: `slimmed` is proven and announced, `slim` was written or checked but not both, `full` is not slim or has neither to show for it, and `refused` is a boot that fails because a service the lease asked for is off or was not checked. */
export type SlimOutcome =
  | { readonly kind: "slimmed"; readonly durationMs: number }
  | { readonly kind: "slim"; readonly detail: string }
  | { readonly kind: "full"; readonly detail?: string }
  | { readonly kind: "refused"; readonly detail: string };

/** why: ADR 0133 §1: what the simulator backend needs of the program that slims, which the daemon hands over; the backend names no service and imports no module that does. */
export interface SimulatorSlimming {
  /** why: why no simulator can be slimmed until the daemon restarts; `undefined` when one can. */
  readonly unavailable: string | undefined;
  /** why: every category there is, to tell a name nobody has from one this worker leaves on. */
  readonly categories: readonly string[];
  /** why: the categories this worker turns off, which a lease's `except` may name. */
  readonly slimCategories: readonly string[];
  /** why: whether a slim simulator of this worker has a service of these needs off. */
  turnsOff(needs: readonly string[]): boolean;
  /** why: for a simulator that is shut down; `check` is for the same one, booted. */
  write(request: {
    readonly udid: string;
    /** why: `undefined` under Xcode's own set. */
    readonly deviceSet: string | undefined;
    readonly settingsFile: string;
    readonly except: readonly string[];
    readonly needs: readonly string[];
  }): Promise<{
    readonly version: string;
    readonly categories: readonly string[];
    check(): Promise<SlimOutcome>;
  }>;
}

/**
 * why: A lease's except list is checked at resolve (ADR 0066 §2), before any device is made: a
 * name no category has, or a category this worker does not slim, can never be served.
 */
export function checkExcept(
  except: readonly string[],
  slimming: SimulatorSlimming | undefined,
): void {
  const slimmed = slimming?.slimCategories ?? [];
  for (const name of except) {
    if (slimming?.categories.includes(name) !== true) {
      throw new BadDeviceRequestError(`unknown slim category "${name}"`);
    }
    if (!slimmed.includes(name)) {
      throw new BadDeviceRequestError(
        `"${name}" is not in this worker's slim categories (${slimmed.join(", ")})`,
      );
    }
  }
}
