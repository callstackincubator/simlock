import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { SqliteDatabase, SqliteSchemaOwner } from "../ports/storage/index.js";
import type { Platform } from "./device.js";
import type {
  ComponentReceipt,
  Driver,
  EnrolledPhysical,
  PhysicalDriverDevice,
  PhysicalInspection,
  PresentPhysical,
  ReclaimResult,
  ReclaimStrategy,
  MissingPrerequisite,
} from "./driver.js";

/**
 * why: ADR 0131 §3: the light half of a backend. It is read without loading the backend's code, or
 * while the backend is not running, so the config loader knows which ids a platform's
 * `virtualDevices` may list and leasing knows which take an image tag. It imports nothing of core.
 */
export interface BackendDefinition {
  readonly platform: Platform;
  readonly id: string;
  /** why: ADR 0131 §4: the platform's declared default backend answers where nothing names one; exactly one definition per platform has it, which a test over the registry holds. */
  readonly default?: true;
  /** why: rows of this backend leave its name out, as 0.12.0 wrote them, so that version can still use the database after a downgrade; at most one definition per platform and kind (virtual or not) has it. A new backend never sets it. */
  readonly unnamedInRows?: true;
  /** why: I14: how the tunnel module words a device of this backend that opens no emulator port ("a Redroid device"); a backend that leaves it out is worded by its platform. */
  readonly deviceNoun?: string;
  /** why: present exactly when the backend has a virtual part: only those ids may be listed in `virtualDevices` or are reserved as tags. */
  readonly virtual?: {
    /** why: whether a lease request may name an image tag on this backend (`avd` only). */
    readonly imageTags: boolean;
    /** why: ADR 0102 §1: the RAM one device of this backend takes, read from the worker's platform settings, so the resource strategy counts a backend's devices at its own size; a backend that quotes none is counted at the platform's. */
    readonly bytesPerDevice?: (settings: Readonly<Record<string, unknown>>) => number;
    /** why: how a component id is recognised without the backend running: the default backend's ids are the versions no other backend owns. */
    readonly components?: {
      readonly owns: (id: string) => boolean;
      readonly versionOf: (id: string) => string;
      readonly idFor: (version: string) => string;
      readonly ownsReceipt: (receipt: ComponentReceipt) => boolean;
    };
  };
}

/** why: ADR 0131 §2: a verb of a part keeps the signature of the `Driver` member it comes from; the platform driver, never the backend, writes the backend's id on what comes back. */
type DriverVerb<Name extends keyof Driver> = NonNullable<Driver[Name]>;

/** why: I1: what the backend's virtual devices have of the seeds the driver keeps (ADR 0061, ADR 0090, ADR 0123). */
export interface BackendSeeds {
  readonly ensure: DriverVerb<"ensureSeed">;
  /** why: a backend whose seeds cannot be settled (a driver built without a process table) leaves it out, so core never asks. */
  readonly settle?: DriverVerb<"settleSeed">;
  readonly settlesEarly?: boolean;
  readonly needsMake: DriverVerb<"needsSeedMake">;
  readonly defaultImageTag?: DriverVerb<"defaultSeedImageTag">;
}

/** why: I1: the sources a backend keeps; `saveRefusal` of its module is present exactly when this is absent. */
export interface BackendSources {
  readonly list: Driver["listSources"];
  /** why: whether this backend made the source, so a call about a source reaches the backend that holds it. */
  readonly owns: (sourceId: string) => boolean;
  readonly destroy: Driver["destroySource"];
  readonly save: Driver["saveSource"];
  readonly seeds?: BackendSeeds;
}

/** why: I1/I12: the images a backend installs as components, found, installed, listed and removed through the verbs of today's `Driver`. */
export interface BackendComponents {
  readonly find: Driver["findComponent"];
  readonly install: Driver["installComponent"];
  readonly list: Driver["listComponents"];
  readonly remove: Driver["removeComponent"];
  readonly footprint: Driver["componentFootprint"];
  /** why: ADR 0148 §1: what this backend could install now; only the platform's default backend is asked. A backend whose images belong to its engine leaves it out. */
  readonly available?: Driver["availableComponents"];
}

/** why: ADR 0131 §2: making, booting, deleting and copying a device. Having this part is the declaration that the backend makes virtual devices. */
export interface VirtualPart {
  readonly resolveSpec: Driver["resolveSpec"];
  readonly provision: Driver["provision"];
  readonly makeReady: Driver["makeReady"];
  readonly shutdown: Driver["shutdown"];
  readonly destroy: Driver["destroy"];
  readonly listManaged: Driver["listManaged"];
  readonly listCatalog: Driver["listCatalog"];
  readonly estimate: Driver["estimate"];
  readonly cpuRoot?: Driver["cpuRoot"];
  readonly oldestRuntime?: NonNullable<Driver["oldestRuntime"]>;
  readonly nameForLease?: Driver["nameForLease"];
  readonly slimTurnsOff?: Driver["slimTurnsOff"];
  readonly agentDeviceEnvironment?: Driver["agentDeviceEnvironment"];
  readonly findLegacy?: Driver["findLegacy"];
  readonly destroyLegacy?: Driver["destroyLegacy"];
  readonly components?: BackendComponents;
  readonly sources?: BackendSources;
}

/** why: ADR 0131 §2: finding, inspecting and cleaning an enrolled device. Having this part is the declaration that the backend serves physical devices. */
export interface PhysicalPart {
  readonly inspect: (id: string) => Promise<PhysicalInspection>;
  readonly listPresent: (
    enrolled: readonly EnrolledPhysical[],
  ) => Promise<readonly PresentPhysical[]>;
  readonly listAttached: () => Promise<readonly string[]>;
  readonly reclaim: (
    device: PhysicalDriverDevice,
    options: { readonly clean: "standard" | "full" },
  ) => Promise<ReclaimResult>;
  readonly reclaimStrategy: (
    device: PhysicalDriverDevice,
    options: { readonly clean: "standard" | "full" },
  ) => ReclaimStrategy;
  readonly estimate: Driver["estimate"];
}

/**
 * why: I1: what a started backend is. What both kinds of device need sits here; the virtual and
 * the physical verbs sit on their parts. `BackendRejectedError` from `start` or any verb means
 * its engine is gone and the driver answers `BackendNotRunningError`. A verb of an absent part is
 * never called.
 */
export interface PlatformBackend {
  readonly leaseEnvironment: Driver["leaseEnvironment"];
  readonly passthrough?: Driver["passthrough"];
  readonly screenCapture?: Driver["screenCapture"];
  readonly input?: Driver["input"];
  readonly deviceTcp?: Driver["deviceTcp"];
  readonly appFiles?: Driver["appFiles"];
  readonly advisories?: Driver["advisories"];
  /** why: the 30 s check of a running backend (ADR 0102 §7): throws `BackendRejectedError` when its engine no longer answers. */
  readonly check?: () => Promise<void>;
  readonly dispose?: () => Promise<void>;
  readonly virtual?: VirtualPart;
  readonly physical?: PhysicalPart;
}

/** why: I2: what a prerequisite check of a backend reads of the host, so it answers when no driver was built. `section` is the platform's config. */
export interface BackendHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
  readonly section: Readonly<Record<string, unknown>>;
}

/** why: I2: a backend's own device data, read and written by the backend that owns the row; the driver keeps the migrations of the tables it already had. */
export interface BackendDeviceData {
  readonly owns: (driverData: unknown) => boolean;
  /** why: `undefined` when the backend has no row for the device, so the platform asks the next backend. */
  readonly read: (database: SqliteDatabase, deviceId: string) => unknown;
  readonly write: (database: SqliteDatabase, deviceId: string, driverData: unknown) => void;
}

export interface BackendPrerequisites {
  readonly check: (host: BackendHost) => Promise<readonly MissingPrerequisite[]>;
  /** why: a listed backend that sets this replaces the platform's own adb check, as `avd`'s whole-SDK check does; Xcode's check on macOS runs whatever is listed. */
  readonly coversPlatform?: true;
}

/** why: what `open` returns: how to start the backend, and how to start it drained (ADR 0102 §4), which makes no device. */
export interface OpenedBackend {
  readonly start: () => Promise<PlatformBackend>;
  readonly startDrained?: () => Promise<PlatformBackend>;
}

/**
 * why: I2: the one thing a backend's index exports. `open` runs once in a daemon's life for every
 * module, listed or not, and does no I/O: what must outlive a restart of the backend lives there.
 * It receives its driver's services by name, never the driver, and never imports another backend.
 */
export interface BackendModule<Services = unknown> {
  readonly definition: BackendDefinition;
  /** why: present exactly when the virtual part has no `sources`; read while the backend is not running. */
  readonly saveRefusal?: string;
  /** why: the error a component id of this backend's kind raises when the backend is not there to know it. */
  readonly unknownComponent?: (id: string) => Error;
  /** why: every table the backend adds, for devices and for sources. */
  readonly tables?: readonly SqliteSchemaOwner[];
  readonly data?: BackendDeviceData;
  readonly prerequisites?: BackendPrerequisites;
  readonly open: (services: Services) => OpenedBackend;
}
