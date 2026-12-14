import type { Driver } from "../../driver-api/index.js";

/** why: the virtual verbs of a `Driver` that one Android backend (the emulator, a container engine) answers for the devices it made; the phone verbs stay with the platform driver's phone part. */
export type AndroidBackend = Pick<
  Driver,
  | "resolveSpec"
  | "provision"
  | "makeReady"
  | "shutdown"
  | "destroy"
  | "listManaged"
  | "listCatalog"
  | "estimate"
  | "listSources"
  | "destroySource"
  | "settleSeed"
  | "ensureSeed"
  | "saveSource"
  | "leaseEnvironment"
  | "passthrough"
  | "screenCapture"
  | "input"
  | "deviceTcp"
>;

/** why: one running backend of the platform driver, in the operator's order. */
export interface AndroidBackendEntry {
  readonly id: string;
  readonly backend: AndroidBackend;
}

export interface AndroidPlatformDriverOptions {
  /** why: serves every phone verb, and the platform-wide ones (root, components, seeds, tools). */
  readonly phones: Driver;
  readonly backends: readonly AndroidBackendEntry[];
  /** why: ids the operator listed that are not running (retrying, or their engine stopped): their devices are unreadable, never gone. */
  readonly notRunning?: readonly string[];
  /** why: ADR 0102 §5: backends taken off the list while records name them, loaded for cleanup only: they take `shutdown` and `destroy` of the devices they made and nothing else. */
  readonly drained?: readonly AndroidBackendEntry[];
  /** why: drained ids whose backend could not be loaded: their devices are unreadable, never gone. */
  readonly drainedNotRunning?: readonly string[];
}
