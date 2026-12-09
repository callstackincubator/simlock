import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver.js";

/** why: the refusals a driver's copy into an app names; the worker's composition turns each into the lease-files code of the same name. */
export class AppFilesError extends Error {
  constructor(
    readonly code: "UNKNOWN_APP" | "BAD_REQUEST" | "APP_FILES_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "AppFilesError";
  }
}

/** why: what a copy into an app's data container takes: `archive` is the path of a tar on the worker's disk, `to` a normalized path relative to the container (`.` for the container itself). */
export interface AppFilesWrite {
  readonly app: string;
  readonly to: string;
  readonly archive: string;
}

// why: an optional driver member beside `deviceTcp`; a platform whose devices cannot take a copy into an app leaves it out, and the lease's push is refused as unsupported (ADR 0100).
export interface AppFiles {
  supports(device: VirtualDriverDevice | PhysicalDriverDevice): boolean;
  // why: an aborted `signal` ends the running step and rejects with its reason.
  write(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesWrite,
    signal: AbortSignal,
  ): Promise<void>;
}
