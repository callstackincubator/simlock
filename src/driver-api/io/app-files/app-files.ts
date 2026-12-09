import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver.js";

/** why: the refusals a driver's copy into or out of an app names; the worker's composition turns each into the lease-files code of the same name. */
export class AppFilesError extends Error {
  constructor(
    readonly code: "UNKNOWN_APP" | "UNKNOWN_FILE" | "BAD_REQUEST" | "APP_FILES_FAILED",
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

/** why: what a copy out of an app's data container takes: `from` is a normalized path relative to the container, `archive` the new file the driver writes a tar with one top entry to, and `onBytes` is told the archive's size before those bytes are written and stops the copy by throwing. */
export interface AppFilesRead {
  readonly app: string;
  readonly from: string;
  readonly archive: string;
  readonly onBytes: (total: number) => void;
}

// why: an optional driver member beside `deviceTcp`; a platform whose devices cannot take a copy into or out of an app leaves it out, and the lease's push or pull is refused as unsupported (ADR 0100).
export interface AppFiles {
  supports(device: VirtualDriverDevice | PhysicalDriverDevice): boolean;
  // why: an aborted `signal` ends the running step and rejects with its reason.
  write(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesWrite,
    signal: AbortSignal,
  ): Promise<void>;
  // why: an aborted `signal` ends the running step and rejects with its reason; a path that is not there is `UNKNOWN_FILE`.
  read(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesRead,
    signal: AbortSignal,
  ): Promise<void>;
}
