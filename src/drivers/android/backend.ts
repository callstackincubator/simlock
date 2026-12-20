import type { Driver } from "../../driver-api/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { BackendSupervisor } from "./backend-supervisor.js";

/** why: I12: the component verbs of a backend whose images are not Android SDK system images; the platform driver sends it the ids it owns (`redroid-<API level>`). */
export type BackendComponents = Pick<
  Driver,
  "findComponent" | "installComponent" | "listComponents" | "removeComponent"
>;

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
  | "settlesSeedsEarly"
  | "needsSeedMake"
  | "defaultSeedImageTag"
  | "saveSource"
  | "saveRefusal"
  | "leaseEnvironment"
  | "passthrough"
  | "screenCapture"
  | "input"
  | "deviceTcp"
  | "cpuRoot"
> & {
  /** why: the 30 s check of a running backend: throws `BackendRejectedError` when its engine no longer answers; a backend with nothing to check leaves it out. */
  readonly check?: () => Promise<void>;
  /** why: I12: the images this backend installs as components; the emulator's are the phone part's (`sdkmanager`). */
  readonly components?: BackendComponents;
};

/** why: one running backend of the platform driver, in the operator's order. */
export interface AndroidBackendEntry {
  readonly id: string;
  readonly backend: AndroidBackend;
  /** why: whether a lease request may name an image tag on this backend (`avd` only); a backend that leaves it out takes none. */
  readonly imageTags?: boolean;
}

export interface AndroidPlatformDriverOptions {
  /** why: serves every phone verb, and the platform-wide ones (root, components, seeds, tools). */
  readonly phones: Driver;
  readonly backends: readonly AndroidBackendEntry[];
  /** why: the backends that start and stop with their engine (ADR 0102 §7): the ids that run, and the drained ones that are loaded, are read from it at every call, beside `backends`. */
  readonly supervisor?: BackendSupervisor;
  /** why: a display listing that leaves out a part it could not read says so. */
  readonly logger?: Logger;
  /** why: ids the operator listed that are not running (retrying, or their engine stopped): their devices are unreadable, never gone. */
  readonly notRunning?: readonly string[];
  /** why: drained ids no backend is registered under: their devices are unreadable, never gone. A drained backend that is registered is the supervisor's, running or not. */
  readonly drainedNotRunning?: readonly string[];
}
