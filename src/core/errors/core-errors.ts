import { RuntimeMissingError, type Platform } from "../../driver-api/index.js";

/**
 * why: errors only core's own parts throw (the component installer, baselines, the seed settler);
 * the errors a driver throws live with the `Driver` contract in `driver-api`.
 */
export class ComponentBusyError extends Error {
  constructor(
    readonly platform: Platform,
    readonly version: string,
  ) {
    super(
      `Cannot remove ${platform} ${version} while a ${platform} component is being installed or ` +
        "removed; try again when it has finished",
    );
    this.name = "ComponentBusyError";
  }
}

export class ComponentInstallTimeoutError extends Error {
  constructor(
    readonly platform: Platform,
    readonly component: string,
    readonly timeoutMs: number,
  ) {
    super(
      `Installing ${platform} ${component} did not finish within downloads.timeoutMs ` +
        `(${String(timeoutMs)}ms), counting the time spent waiting for another download`,
    );
    this.name = "ComponentInstallTimeoutError";
  }
}

/** why: a request naming a baseline also named a field that differs from it; `field` is the first that differs. */
export class BaselineMismatchError extends Error {
  constructor(
    readonly baselineName: string,
    readonly field: "platform" | "model" | "osVersion" | "mode" | "imageTag",
    message: string,
  ) {
    super(message);
    this.name = "BaselineMismatchError";
  }
}

/** why: a request named a baseline whose runtime or image is gone, so no copy of it can be made. */
export class BaselineStaleError extends Error {
  constructor(
    readonly baselineName: string,
    readonly reason: string,
  ) {
    super(`baseline ${baselineName} is stale: ${reason}`);
    this.name = "BaselineStaleError";
  }
}

/** why: a settle or the make an operator asked for failed, or the operator's 60 minutes ran out (ADR 0090 §4). */
export class SeedSettleFailedError extends Error {
  constructor(
    readonly platform: Platform,
    readonly model: string,
    readonly reason: "failed" | "timed-out",
    message: string,
  ) {
    super(message);
    this.name = "SeedSettleFailedError";
  }
}

/** why: the daemon is stopping, so the settler takes no more work (ADR 0090 §2). */
export class SeedSettlerStoppedError extends Error {
  constructor() {
    super("The daemon is stopping");
    this.name = "SeedSettlerStoppedError";
  }
}

export class ComponentBeingRemovedError extends RuntimeMissingError {
  constructor(platform: Platform, version: string) {
    super(platform, version);
    this.message = `${platform} ${version} is being removed; no new device is created on it`;
    this.name = "ComponentBeingRemovedError";
  }
}

export class ComponentInstallerClosedError extends Error {
  constructor(operation: "install" | "removal" = "install") {
    super(`The daemon is stopping; the component ${operation} was ended`);
    this.name = "ComponentInstallerClosedError";
  }
}

export class InstanceIdentityError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message);
    this.name = "InstanceIdentityError";
  }
}

/** why: the lease has ended and no baseline was kept, which the caller must be told apart from a refusal. */
export class BaselineSaveFailedError extends Error {
  constructor(
    readonly baselineName: string,
    readonly leaseId: string,
    readonly reason: string,
  ) {
    // why: a driver's failure text may end with its own full stop, which a second would double.
    const stop = /[.!?]\s*$/.test(reason) ? "" : ".";
    super(
      `baseline ${baselineName} was not saved: ${reason.trimEnd()}${stop} Lease ${leaseId} has ended.`,
    );
    this.name = "BaselineSaveFailedError";
  }
}

/** why: a remove names a baseline the worker does not hold. */
export class UnknownBaselineError extends Error {
  constructor(readonly baselineName: string) {
    super(`no baseline named "${baselineName}" on this worker`);
    this.name = "UnknownBaselineError";
  }
}

/** why: a remove would delete a device a lease holds, which no operation may do. */
export class BaselineInUseError extends Error {
  constructor(
    readonly baselineName: string,
    readonly leaseId: string,
  ) {
    super(`baseline ${baselineName} is in use by lease ${leaseId}`);
    this.name = "BaselineInUseError";
  }
}
