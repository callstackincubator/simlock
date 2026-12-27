import type { EventMap } from "../bus/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessEntry } from "../ports/supervision/index.js";
import type { SqliteDatabase, SqliteSchemaOwner } from "../ports/storage/index.js";
import type { DeviceInputFactory } from "./io/input/index.js";
import type { AppFiles } from "./io/app-files/index.js";
import type { DeviceTcp } from "./io/tcp/index.js";
import type { ScreenCapture } from "./io/screen/index.js";
import type {
  AbsentReason,
  DeviceClass,
  DeviceMode,
  DeviceRecord,
  DeviceSpec,
  PhysicalClass,
  PhysicalDevice,
  Platform,
  VirtualDevice,
  VirtualSpec,
} from "./device.js";

export interface DeviceDataTable extends SqliteSchemaOwner {
  write(database: SqliteDatabase, deviceId: string, driverData: unknown): void;
  read(database: SqliteDatabase, deviceId: string): unknown;
  /** why: ADR 0131 §4: the backend a stored device or baseline of the platform belongs to when its row names none (`BackendDefinition.unnamedInRows`). */
  readonly unnamedBackends?: { readonly physical?: string; readonly virtual?: string };
}

export interface ExactDeviceRequest {
  readonly platform: Platform;
  readonly model: string;
  readonly osVersion?: string;
  readonly mode?: DeviceMode;
  readonly imageTag?: string;
  /** why: the Android backend the request names (`[a-z][a-z0-9-]{0,31}`); absent on a request that names none. */
  readonly backend?: string;
  readonly except?: readonly string[];
  /** why: set only by leasing's attempt with a worker's default image tag, never from the wire; Redroid, which has no image tags, then refuses it as a missing runtime, so leasing tries the request as it came (ADR 0078 §2). */
  readonly defaultTag?: true;
}

export interface DeviceRequest extends Omit<ExactDeviceRequest, "defaultTag" | "model"> {
  /** why: the name of the baseline the request wants a copy of; the coordinator checks it against the baseline and resolves the spec from it. */
  readonly baseline?: string;
  readonly model?: string;
  readonly class?: DeviceClass;
  readonly physical?: boolean;
  /** why: the slim features the lease needs (ADR 0105 §1); leasing hands them to `makeReady` only for a slim spec, and the device reports them whatever its mode. Not on `ExactDeviceRequest`: `resolveSpec` never reads it. */
  readonly needs?: readonly string[];
}

export interface DriverDevice {
  readonly deviceId: string;
  readonly driverData: unknown;
  readonly address: string;
  readonly mode?: DeviceMode;
  /** why: the backend its record's spec names, so a platform driver of several backends sends a verb to the one that made it. */
  readonly backend?: string;
}

export type VirtualDriverDevice = DriverDevice & { readonly physical: false };

export type PhysicalDriverDevice = DriverDevice & {
  readonly physical: true;
  readonly enrolledApps: readonly string[];
  /** why: set for a network phone only, so the driver checks it still reaches that phone (ADR 0080 §2). */
  readonly hardwareSerial?: string;
};

export function isPhysicalDriverDevice(device: DriverDevice): device is PhysicalDriverDevice {
  return (device as Partial<PhysicalDriverDevice>).physical === true;
}

/** why: what a presence read asks about one enrolled phone; the hardware serial lets a driver tell a phone from another one at the same network address (ADR 0080 §2). */
export interface EnrolledPhysical {
  readonly driverDeviceId: string;
  readonly hardwareSerial?: string;
  /** why: ADR 0131 I8: the backend the phone's record names, so a platform of several physical backends asks the one that serves it. */
  readonly backend?: string;
}

export interface PresentPhysical {
  readonly driverDeviceId: string;
  readonly present: boolean;
  readonly osVersion?: string;
  readonly reason?: AbsentReason;
}

export function toDriverDevice(device: VirtualDevice): VirtualDriverDevice;
export function toDriverDevice(device: PhysicalDevice): PhysicalDriverDevice;
export function toDriverDevice(device: DeviceRecord): VirtualDriverDevice | PhysicalDriverDevice;
export function toDriverDevice(device: DeviceRecord): VirtualDriverDevice | PhysicalDriverDevice {
  const base = {
    address: device.address ?? "",
    deviceId: device.driverDeviceId,
    driverData: device.driverData,
  };
  return device.physical
    ? {
        ...base,
        enrolledApps: device.enrolledApps,
        ...(device.hardwareSerial === undefined ? {} : { hardwareSerial: device.hardwareSerial }),
        ...(device.spec.backend === undefined ? {} : { backend: device.spec.backend }),
        physical: true,
      }
    : {
        ...base,
        ...(device.spec.backend === undefined ? {} : { backend: device.spec.backend }),
        physical: false,
      };
}

export function uninstallPlan(
  listedNow: readonly string[],
  enrolledApps: readonly string[],
): { readonly uninstall: readonly string[]; readonly missing: readonly string[] } {
  const enrolled = new Set(enrolledApps);
  const listed = new Set(listedNow);
  return {
    missing: enrolledApps.filter((app) => !listed.has(app)),
    uninstall: listedNow.filter((app) => !enrolled.has(app)),
  };
}

/**
 * why: Observed boot state of a managed device. `transitioning` covers states a
 * driver cannot settle into `running` or `stopped` yet -- simulators report
 * `Booting` / `Shutting Down`, emulators appear `offline` in `adb devices`
 * before they answer `getprop` -- and must never produce a drift finding.
 */
export type ObservedRunState = "running" | "stopped" | "transitioning";

/**
 * why: Provenance-mark readings for one managed device. Simlock writes the same
 * token into two regions of a device it owns: one that survives a fresh-state
 * erase and one the erase destroys. Comparing the pair is what makes a foreign
 * erase visible -- an erased device still exists and still boots, so run-state
 * comparison alone can never see it.
 *
 * Where each region lives is the driver's business; the core only compares.
 */
export interface ObservedMark {
  readonly durable: string | undefined;
  readonly erasable: string | undefined;
  /** why: Unreadable is not absent and must never be reported as an erase. */
  readonly erasableReadable: boolean;
}

export interface ObservedDevice extends DriverDevice {
  readonly runState: ObservedRunState;
  readonly mark?: ObservedMark;
  /** why: ADR 0103 §3: set by a sandboxed worker's driver for a running simulator, `false` only when its check ran and failed; a lease on such a device is lost. */
  readonly sandboxed?: boolean;
}

export interface DriverReality {
  readonly devices: readonly ObservedDevice[];
  readonly processes: readonly DriverDevice[];
  /**
   * why: a backend of this platform whose devices could not be listed (its engine is down): a device
   * whose spec names it is neither running nor missing, so core leaves it alone.
   */
  readonly unreadableBackends?: readonly string[];
}

export interface ReclaimResult {
  readonly state: "ready" | "shutdown";
  readonly strategy: "erase" | "snapshot" | "wipe" | "uninstall";
  readonly missingApps?: readonly string[];
}

export type ReclaimStrategy = ReclaimResult["strategy"];

/**
 * why: `reclaim` carries the clean level because the strategies differ by an order of magnitude
 * (iOS `erase` tens of seconds, Android `snapshot` restore a few); one blended number is wrong for both.
 */
export type DriverEstimate =
  | { readonly operation: "provision" }
  | {
      readonly operation: "boot";
      /** why: With a `device` a driver may quote that device's own boot path, which it reads asynchronously. */
      readonly device?: DriverDevice;
      readonly purpose?: "prepare" | "recover";
    }
  | { readonly operation: "reclaim"; readonly clean: "standard" | "full" };

export interface DriverCatalogEntry {
  readonly models: readonly string[];
  readonly runtimes: readonly string[];
  readonly defaultRuntime: string | undefined;
  readonly modelRuntimes: Readonly<Record<string, readonly string[]>>;
  /** why: ADR 0118 §2: per model, the levels of `modelRuntimes` where every fitting image needs its tag named, so an untagged lease must not take them; absent when no model has one. */
  readonly tagOnlyRuntimes?: Readonly<Record<string, readonly string[]>>;
  readonly modelAliases: Readonly<Record<string, readonly string[]>>;
  readonly modelClasses: Readonly<Record<string, DeviceClass>>;
  readonly images?: readonly DriverCatalogImage[];
  readonly customModels?: readonly string[];
  /** why: each listed model's stable machine id from its platform's tooling, keyed like `modelRuntimes`; a model with no id of its own has no entry. */
  readonly modelDetails?: Readonly<Record<string, DriverModelDetail>>;
  /** why: ADR 0066 §5: the iOS driver names the categories it slims, so a gateway routes an `except` lease by them. */
  readonly slimCategories?: readonly string[];
  /** why: `false` from a platform driver none of whose virtual backends runs, so its phones still route (ADR 0084 §3). */
  readonly virtualDevices?: false;
}

export interface DriverModelDetail {
  readonly id: string;
  /** why: set only from the tooling's own data; absent when the tooling says nothing either way. */
  readonly legacy?: boolean;
}

export interface DriverCatalogImage {
  readonly runtime: string;
  readonly tag: string;
  readonly abi: string;
}

export interface DriverAdvisory {
  readonly code: string;
  readonly message: string;
}

export interface MissingPrerequisite {
  readonly prerequisite: string;
  readonly message: string;
  readonly remedy: string;
}

/**
 * why: Looks for one platform's prerequisites on this machine. Deliberately not a `Driver` method:
 * it has to answer exactly when the driver could not be built, because a prerequisite is
 * missing. Read-only -- it never installs, downloads or writes -- and every process it starts
 * is bounded. It rejects when it cannot tell, rather than reporting something missing.
 */
export interface PrerequisiteCheck {
  readonly platform: Platform;
  check(): Promise<readonly MissingPrerequisite[]>;
}

export interface DriverToolVersion {
  readonly name: string;
  readonly version: string;
  readonly build?: string;
}

export type DriverRefusalReason =
  | "not-connected"
  | "network-only"
  | "untrusted"
  | "developer-mode-off"
  | "os-too-old"
  | "unsupported-kind"
  | "locked"
  | "unreadable"
  | "virtual-device";

export type PhysicalInspection =
  | {
      readonly enrollable: true;
      readonly driverDeviceId: string;
      readonly model: string;
      readonly osVersion: string;
      readonly class: PhysicalClass;
      readonly apps: readonly string[];
      /** why: a network phone's `ro.serialno`, so one phone keeps one record whatever address it is reached at (ADR 0080 §2); absent for USB phones. */
      readonly hardwareSerial?: string;
      /** why: ADR 0131 I8: the backend that read the phone, written by the platform driver; enrolment stores it. */
      readonly backend?: string;
    }
  | {
      readonly enrollable: false;
      readonly reason: DriverRefusalReason;
      readonly message: string;
    };

/** why: a device that booted once and was shut down, kept only to be copied into a lease's device (ADR 0061 §1). */
export interface DriverSource {
  readonly id: string;
  readonly kind: "seed" | "baseline";
  readonly model: string;
  readonly osVersion: string;
  readonly imageTag?: string;
  /** why: absent when it could not be counted. */
  readonly sizeBytes?: number;
  /** why: reads after "is stale:", at most 300 characters. */
  readonly staleReason?: string;
  /** why: a simulator in the sources set that no row names; only `doctor --purge-orphans` destroys it, never nuke (ADR 0061 §1). */
  readonly orphan?: true;
  /** why: set on a seed only: whether it was saved after a copy of it settled (ADR 0090); absent on a baseline. */
  readonly settled?: boolean;
  /** why: set on a seed only: the plain leases copied from it since it was made; absent on a baseline. */
  readonly leases?: number;
}

/** why: ADR 0090 §3: what a driver answers once it has replaced a quick seed with its settled copy. */
export interface DriverSettleResult {
  readonly sourceId: string;
  readonly sizeBytes?: number;
  readonly settledAfterMs: number;
  readonly reason: "idle" | "cap";
}

/** why: what an install of one component needs: `bytes` at its most, on the disk `path` is or would be made on. `estimated` when the real size is not known (ADR 0148 §2). */
export interface ComponentFootprint {
  readonly path: string;
  readonly bytes: number;
  readonly estimated: boolean;
}

/** why: one version an install could fetch now. `version` is the text `installComponent` takes and `listComponents` shows, `bytes` what the install needs at its most, `estimated` when its real size is not known. */
export interface OfferedComponent {
  readonly version: string;
  readonly bytes: number;
  readonly estimated: boolean;
  readonly installed: boolean;
}

/** why: a list shows and the vendor's tool decides (ADR 0148 §3), so an install by name can still work with `list-unreadable` and `nothing-listed`, and with `failed` unless the platform did not start. `downloads-disabled` stops every install of the platform; `license-not-accepted` and `tools-missing` stop every iOS runtime and Android emulator image, but not an image of an Android backend that needs no SDK, when the platform started. */
export type NoComponentsCode =
  | "downloads-disabled"
  | "failed"
  | "license-not-accepted"
  | "list-unreadable"
  | "nothing-listed"
  | "tools-missing";

export interface NoComponents {
  readonly code: NoComponentsCode;
  readonly reason: string;
}

/** why: ADR 0148 §1: what a driver could install now, newest first, and the disk (`path`) it would land on; or why it can offer nothing. `notices` are sentences for the reader of the list. */
export type ComponentOffer =
  | {
      readonly path: string;
      readonly components: readonly OfferedComponent[];
      readonly notices: readonly string[];
    }
  | {
      readonly unavailable: NoComponents;
      /** why: when the list could not be read: what an install by name is counted with, an estimate, and the disk it would land on. */
      readonly byName?: { readonly path: string; readonly bytes: number };
    };

export interface Driver {
  /** why: ADR 0119 §1: a driver whose background settle skips the quiet rule and starts after the seed's first lease; core names no platform for it. */
  readonly settlesSeedsEarly?: boolean;
  /** why: a ready virtual device the driver cannot tell is still alive from its record (an Android emulator adb dropped) is confirmed with `makeReady` purpose `confirm` before it is granted. */
  readonly confirmReadyBeforeGrant?: boolean;
  /** why: a driver that can show a lease's label as its simulator's name offers this, so a warm device is named without a boot; it never rejects for a rename that fails. */
  readonly nameForLease?:
    | ((device: VirtualDriverDevice, label: string) => Promise<void>)
    | undefined;
  /** why: the oldest runtime version the model's own range reaches, installed or not, so a refusal can tell a range the model pairs below from one no runtime of it could fill; `undefined` for an unknown model. */
  oldestRuntime?(model: string): Promise<string | undefined>;
  /** why: ADR 0105 §4: a driver that can keep a lease's needs on answers whether a slim boot on this worker turns off a service of any of them, so a ready device is booted again only then. */
  readonly slimTurnsOff?: ((needs: readonly string[]) => boolean) | undefined;
  /** why: ADR 0061 §4: the words that refuse `baseline save` for a device of a backend that keeps no sources, asked before the lease ends so the lease goes on; absent or `undefined` saves. */
  saveRefusal?(device: VirtualDriverDevice): string | undefined;
  readonly platform: Platform;
  readonly defaultModels: Readonly<Partial<Record<DeviceClass, readonly string[]>>>;
  readonly deviceRoot: string;
  /**
   * why: Ownership is proven once, at startup, and then trusted for the life of the process --
   * tolerable for reporting, not for destroying. A daemon that has been up for days is one
   * `mv` or one symlink away from `deviceRoot` naming the user's own device set, at which
   * point `listManaged` answers with every simulator on the machine and
   * `doctor --purge-orphans` would destroy them. Only the driver can re-run the check,
   * because only it knows how its root was built (architecture rule 2).
   */
  /** why: a driver whose set has no owned root (iOS under `default`, ADR 0048 §2) proves a device ours by its durable mark, read again for the `device` given. */
  revalidateRoot(device?: DriverDevice): Promise<void>;
  resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec>;
  /** why: a component can name whatever is newest, so a driver may have to ask the vendor which release that is; `signal` ends that read. */
  findComponent(
    component: string,
    options?: { readonly signal: AbortSignal },
  ): Promise<InstalledComponent | undefined>;
  /** why: the OS version and backend a component supplies, so a model is checked against what the install makes; a driver that leaves it out has each component serve its own id as the version, on no named backend. */
  componentServes?(component: string): { readonly backend?: string; readonly osVersion: string };
  installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult>;
  /** why: ADR 0148 §1: only the driver knows what an install of this component needs, and it may read the vendor's list to answer, so it is asked once, right before an install. An unreadable list answers an estimate; undefined reserves nothing, as a component that lives outside the host's disk. `signal` ends the read. */
  componentFootprint(
    component: string,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentFootprint | undefined>;
  /** why: ADR 0148 §1 and §4: the versions the vendor publishes that this machine's tools and CPU run. It reads the vendor's list, so it is asked only when somebody wants the list; `signal` ends the read. */
  availableComponents(options: { readonly signal: AbortSignal }): Promise<ComponentOffer>;
  /**
   * why: Counting `foreignDevices` is the only place a driver looks at devices outside its own root;
   * it reads them and never writes there (safety rule 1).
   */
  listComponents(options?: {
    /** why: a display listing may leave out the components of a part that cannot be read; a removal's count never may, so the default rejects. */
    readonly partial?: boolean;
    /** why: a removal reads only the part that owns this component id, so another part that cannot be read does not decide it. */
    readonly component?: string;
  }): Promise<readonly DriverComponent[]>;
  removeComponent(
    receipt: ComponentReceipt,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentRemoval>;
  /**
   * why: `signal` asks the driver to give up a long provision and reject with `signal.reason`; a driver may ignore it (the warm pool's stop passes it).
   */
  provision(
    spec: VirtualSpec,
    options?: { readonly source?: string; readonly signal?: AbortSignal },
  ): Promise<DriverDevice>;
  /** why: ready sources only; a source being made is never listed (ADR 0061 §1). */
  listSources(): Promise<readonly DriverSource[]>;
  destroySource(sourceId: string): Promise<void>;
  /** why: a refused driver lists sources without deleting interrupted makes. Nuke retries those explicitly. */
  cleanupInterruptedSources?(): Promise<void>;
  /**
   * why: the pid of the virtual device's topmost process in `processes`, so core can add up the CPU of its tree; pure, no I/O. `undefined` when none or more than one process fits, and a throw is read as `undefined`. A driver without it shows no CPU figure.
   */
  cpuRoot?(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined;
  /**
   * why: ADR 0090 §3: boots a copy of the ready quick seed `sourceId`, waits until the copy's own
   * processes are idle, saves it as the kind's new seed and deletes the quick seed. Absent on a
   * driver that does not settle, which core never asks. Rejects with the signal's reason when aborted.
   */
  settleSeed?(
    sourceId: string,
    options: { readonly signal: AbortSignal; readonly capAfterReadyMs?: number },
  ): Promise<DriverSettleResult>;
  /**
   * why: ADR 0123: whether a provision of `spec` with no source would make a new seed now, so core stops a background settle for it. Reads only: takes no lock, deletes nothing, starts no make. Absent on a driver without seeds.
   */
  needsSeedMake?(spec: VirtualSpec): Promise<boolean>;
  /**
   * why: #2606: the image tag a seed of `spec` is made under when the spec names none, so core finds a settled seed by it. Reads only. Absent on a driver whose seeds carry no tag.
   */
  defaultSeedImageTag?(spec: VirtualSpec): Promise<string | undefined>;
  /** why: ADR 0090 §4: the kind's fresh ready seed, made as a provision would if it is missing or stale. */
  ensureSeed?(spec: VirtualSpec): Promise<{
    readonly sourceId: string;
    readonly settled: boolean;
    readonly leases: number;
    readonly sizeBytes?: number;
    readonly imageTag?: string;
  }>;
  /**
   * why: keeps a copy of a device as a baseline source (ADR 0061 §4). The driver writes the
   * source's row, kind `baseline`, state `making`, before any folder or simulator exists, shuts the
   * device down cleanly itself, makes the copy in its own sources area and sets the row `ready`.
   * `sizeBytes` is absent when it could not be counted.
   */
  saveSource(
    device: VirtualDriverDevice,
  ): Promise<{ sourceId: string; sizeBytes?: number; imageTag?: string }>;
  /**
   * why: Boots the device and returns it with a freshly read `address`. Never trust the address a
   * caller passed in or one captured at `provision` -- an Android console port is assigned per
   * boot, so a device coming back from `shutdown` (or a driver restart) can land on a different
   * one. `deviceId` and the registry-relevant parts of `driverData` do not change.
   */
  makeReady(
    device: VirtualDriverDevice,
    options: {
      /** why: `confirm` finds an already ready device still alive and starts no process; it fails when the device does not answer in time. */
      readonly purpose: "prepare" | "recover" | "confirm";
      readonly mode: DeviceMode;
      readonly except?: readonly string[];
      readonly needs?: readonly string[];
      /** why: the lease's label, given on a `prepare` boot made for a lease; a driver that can name its device by it does. */
      readonly label?: string;
    },
  ): Promise<DriverDevice>;
  reclaim(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    options: { readonly clean: "standard" | "full" },
  ): Promise<ReclaimResult>;
  reclaimStrategy(
    device: VirtualDriverDevice | PhysicalDriverDevice,
    options: { readonly clean: "standard" | "full" },
  ): ReclaimStrategy;
  shutdown(device: VirtualDriverDevice): Promise<void>;
  destroy(device: VirtualDriverDevice): Promise<void>;
  listManaged(): Promise<DriverReality>;
  inspectPhysical(id: string): Promise<PhysicalInspection>;
  listPresentPhysical(enrolled: readonly EnrolledPhysical[]): Promise<readonly PresentPhysical[]>;
  /** why: a read made beyond enrolled IDs; canonical IDs of the phones on USB in any state, sorted, no duplicates, and a throw (never an empty list) when the platform cannot be read. */
  listAttachedPhysical(): Promise<readonly string[]>;
  /**
   * why: a driver may keep its answer for a while; `fresh` reads the host again, for a caller about to refuse a request from the listing. `backend` answers that backend's own entry; without it a driver of several backends answers the merged one.
   */
  listCatalog(options?: {
    readonly fresh?: boolean;
    readonly backend?: string;
  }): Promise<DriverCatalogEntry>;
  /** why: ADR 0131 §4: the platform's declared default backend (I5), which answers where nothing names one; a driver without backends has none. */
  readonly defaultBackend?: string | undefined;
  /** why: I14: how a refusal words this device when its backend declares a noun for it; undefined where the platform's wording stands. */
  deviceNoun?(device: VirtualDriverDevice | PhysicalDriverDevice): string | undefined;
  /** why: the ids of the backends of this platform that are running, in the operator's order; a driver with one way to make devices leaves it out. */
  readonly backends?: (() => readonly string[]) | undefined;

  /** why: ADR 0102 §4: the ids of backends the operator took off the list while records name them, loaded for cleanup only; they make no devices and are in no catalog. */
  drainedBackends?(): readonly string[];

  /** why: whether a lease request may name an image tag on this running backend; a driver that leaves it out takes tags on every backend. */
  backendTakesImageTags?(backend: string): boolean;
  estimate(
    estimate: DriverEstimate & { readonly operation: "boot"; readonly device: DriverDevice },
    spec: DeviceSpec,
  ): number | Promise<number>;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number;
  leaseEnvironment(
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): Readonly<Record<string, string>>;
  virtualLeaseEnvironment(): Readonly<Record<string, string>>;
  /** why: what agent-device's simulator daemon needs of the worker and no lease's grant may carry (the folder of the sandbox's `xcrun`); optional so a platform with none leaves it out. */
  agentDeviceEnvironment?(): Readonly<Record<string, string>>;
  /** why: Android must reap the adb server it supervises by pid; nothing else can. */
  dispose?(): Promise<void>;
  /** why: Spelled `| undefined` so a driver that decides at construction can still say it has none. */
  readonly passthroughTools?: readonly string[] | undefined;
  // why: optional because a platform whose screen cannot be taken leaves it out, and the stream
  // module learns that from its absence rather than from a platform name.
  readonly screenCapture?: ScreenCapture | undefined;
  // why: optional like `screenCapture`: a platform whose device takes no input leaves it out, and a
  // lease's input socket then says the device is unavailable.
  readonly input?: DeviceInputFactory | undefined;
  // why: optional like `input`: a platform whose device cannot reach a port on the worker leaves it out, and a tunnel is then refused as unsupported.
  readonly deviceTcp?: DeviceTcp | undefined;
  // why: optional like `deviceTcp`: a platform whose devices cannot take a copy into or out of an app's data container leaves it out, and a lease's push or pull is then refused as unsupported.
  readonly appFiles?: AppFiles | undefined;
  /** why: `device.exec` has no pseudo-terminal (ADR 0005 §19c), so a driver may refuse there what it allows locally. */
  passthrough?(
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand>;
  findLegacy?(driverDeviceId: string): Promise<LegacyDevice | undefined>;
  destroyLegacy?(device: VirtualDriverDevice): Promise<void>;
  advisories?(): Promise<readonly DriverAdvisory[]>;
  toolVersions?(): Promise<readonly DriverToolVersion[]>;
}

export interface LegacyDevice {
  readonly device: DriverDevice;
  readonly path?: string;
}

// why: the frontend that runs it merges `env` over a base environment (the CLI's own; for
// `device.exec`, the daemon's allowlisted keys), because a tool spawned without `PATH` would not
// be found, and then deletes every key in `unsetEnv` from the child's.
export interface PassthroughCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly unsetEnv?: readonly string[];
}

/**
 * why: a driver cannot see the process that will run its command or the lease's platform, so
 * the caller states `hasTerminal` (to refuse what needs one, a bare `adb shell`) and, on
 * `device.exec`, the lease's `platform` (to refuse a tool that is another platform's). It is
 * not a general-purpose "who is asking".
 */
export interface PassthroughContext {
  readonly hasTerminal: boolean;
  readonly platform?: Platform;
  readonly leaseFolder?: string;
}

/**
 * why: The wrappers exist to inject scoping
 * flags, and injecting them into `simctl delete` would hand back exactly the capability
 * the containment root exists to remove -- so the refusal, and the message naming what to
 * run instead, live with the driver that knows which verbs those are.
 */
export class PassthroughRefusedError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = "PassthroughRefusedError";
  }
}

type DriverRejectionEvent =
  | "driver.root-rejected"
  | "driver.adb-server-rejected"
  | "driver.sandbox-rejected";

export type SandboxRejectionReason =
  | "not-apple-silicon"
  | "unchecked-macos"
  | "unchecked-xcode"
  | "missing-files"
  | "device-set";

/** why: ADR 0103 §4: a sandboxed worker whose Mac, Xcode, build or device set the sandbox was not checked on serves no iOS, and says why; Android starts. */
export class SandboxRejectedError extends Error {
  constructor(
    readonly reason: SandboxRejectionReason,
    summary: string,
    readonly platform: Platform = "ios",
  ) {
    super(summary);
    this.name = "SandboxRejectedError";
  }
}

export type AdbServerRejectionReason = "occupied" | "start-failed" | "invalid-port";

export type RootRejectionReason =
  | "not-absolute"
  | "missing-marker"
  | "invalid-marker"
  | "wrong-instance"
  | "symlink"
  | "wrong-owner"
  | "wrong-permissions"
  | "non-empty-unowned-root"
  | "unreadable"
  | "invalid-device-set"
  | "device-set-changed";

/**
 * why: Typed rather than a bare `string` so a reason that no
 * documented vocabulary contains cannot reach `doctor` output or the bus: the whole value
 * of publishing these words is that a user who reads one can look it up.
 */
export type DriverRejectionReason =
  | RootRejectionReason
  | AdbServerRejectionReason
  | SandboxRejectionReason;

/**
 * why: The pairing is the point. The core forwards `payload` to the bus without reading it, so
 * this is the only place the wire contract in `docs/internal/EVENTS.md` can still be checked -- a
 * wider `Record<string, string | number>` would type-check an adb rejection carrying a
 * string port, or a root rejection with no root at all, and it would reach
 * `simlock events --json` unexamined.
 */
interface DriverRefusal<Event extends DriverRejectionEvent> {
  readonly platform: Platform;
  readonly event: Event;
  readonly payload: EventMap[Event];
  /**
   * why: The refusal's vocabulary term (`missing-marker`, `occupied`, ...), stated separately
   * rather than read back out of `payload`, which is a wire contract the core does not
   * open. `doctor` reports it as the failing reason.
   */
  readonly reason: DriverRejectionReason;
  /**
   * why: the `simlock <tool>` wrappers this driver would have answered to are carried because a passthrough that finds no driver is otherwise indistinguishable
   * from a host with no SDK, and safety rule 9 promises Simlock reports *why*. The core
   * only compares it to the requested tool name; the name itself is the driver's.
   */
  readonly passthroughTools?: readonly string[];
  readonly summary: string;
}

/**
 * why: A driver that refuses to start fails closed and takes only
 * its own platform with it (safety rule 9), so the daemon has to be able to report the
 * refusal without understanding it: the driver module names the event and builds the
 * payload, and the core carries both to the bus and to `doctor` unread.
 */
export type DriverRejection =
  | DriverRefusal<"driver.root-rejected">
  | DriverRefusal<"driver.adb-server-rejected">
  | DriverRefusal<"driver.sandbox-rejected">;

/** why: ADR 0102 §7: why a backend an operator listed is not running; the words are the ones `driver.backend-rejected` carries. */
export type BackendRejectionReason = EventMap["driver.backend-rejected"]["reason"];

const BACKEND_REASON_WORD = /^[a-z][a-z-]{0,63}$/;

/** why: a backend that cannot start costs only itself: the platform's other backends and its phones run, and the daemon says why. */
export class BackendRejectedError extends Error {
  constructor(
    readonly reason: BackendRejectionReason,
    message: string,
  ) {
    super(message);
    if (!BACKEND_REASON_WORD.test(reason)) {
      throw new TypeError(`A backend's rejection reason is a lowercase word, not "${reason}"`);
    }
    this.name = "BackendRejectedError";
  }
}

/** why: the fact of a listed backend that did not start, which the daemon emits as `driver.backend-rejected` once it serves; the platform itself is not rejected, so `doctor` does not name it unavailable. */
export interface BackendRejection {
  readonly event: "driver.backend-rejected";
  readonly payload: EventMap["driver.backend-rejected"];
}

export type ComponentReceipt = Readonly<Record<string, string>>;

export function sameReceipt(left: ComponentReceipt, right: ComponentReceipt): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
  );
}

/** why: the backend and OS version (API level) of the devices a component makes possible; no backend on iOS. */
export interface ComponentServes {
  readonly backend?: string;
  readonly osVersion: string;
}

export interface InstalledComponent {
  readonly version: string;
  readonly receipt: ComponentReceipt;
  readonly serves: ComponentServes;
}

export interface DriverComponent extends InstalledComponent {
  readonly variant?: string;
  readonly sizeBytes?: number;
  readonly foreignDevices: number;
}

export interface ComponentInstallResult extends InstalledComponent {
  readonly outcome: "installed" | "already-installed";
  /** why: ADR 0148 §5: the disk an install that ended has kept, less than it needed while it ran. A driver that cannot measure all of it leaves it out, and the whole need stays counted. */
  readonly keptBytes?: number;
}

export interface ComponentRemoval {
  readonly sizeBytes?: number;
  readonly residue?: string;
}

export const COMPONENT_REMOVAL_TIMEOUT_MS = 5 * 60_000;

export async function removeListedComponent<Listed extends DriverComponent>(options: {
  readonly platform: Platform;
  readonly receipt: ComponentReceipt;
  readonly list: () => Promise<readonly Listed[]>;
  readonly remove: (component: Listed) => Promise<{ readonly residue?: string }>;
}): Promise<ComponentRemoval> {
  const { platform, receipt } = options;
  const target = (await options.list()).find((listed) => sameReceipt(listed.receipt, receipt));
  if (target === undefined) {
    throw new ComponentNotOwnedError(
      platform,
      `The ${platform} component Simlock installed is no longer installed as Simlock installed ` +
        "it, so Simlock will not remove anything",
    );
  }
  if (target.foreignDevices > 0) {
    throw new ComponentInUseError(platform, target.version, {
      devices: 0,
      foreignDevices: target.foreignDevices,
    });
  }
  const { residue } = await options.remove(target);
  if ((await options.list()).some((listed) => sameReceipt(listed.receipt, receipt))) {
    throw new DriverCrashError(
      `${platform} ${target.version} is still installed after it was removed`,
      {
        answered: true,
      },
    );
  }
  return {
    ...(target.sizeBytes === undefined ? {} : { sizeBytes: target.sizeBytes }),
    ...(residue === undefined ? {} : { residue }),
  };
}

export class ComponentNotOwnedError extends Error {
  constructor(
    readonly platform: Platform,
    message: string,
  ) {
    super(message);
    this.name = "ComponentNotOwnedError";
  }
}

export class ComponentInUseError extends Error {
  readonly devices: number;
  readonly foreignDevices: number;

  constructor(
    readonly platform: Platform,
    readonly version: string,
    counts: { readonly devices: number; readonly foreignDevices: number },
  ) {
    super(
      `${platform} ${version} is in use by ${String(counts.devices)} Simlock ` +
        `${counts.devices === 1 ? "device" : "devices"} and ${String(counts.foreignDevices)} ` +
        `other ${counts.foreignDevices === 1 ? "device" : "devices"}; delete ` +
        `${counts.devices + counts.foreignDevices === 1 ? "it" : "them"} before removing it`,
    );
    this.name = "ComponentInUseError";
    this.devices = counts.devices;
    this.foreignDevices = counts.foreignDevices;
  }
}

export interface ComponentInstallProgress {
  readonly stage: "downloading";
  readonly percent: number;
}

function runtimeMissingFor(platform: Platform, osVersion: string): string {
  return `Runtime missing for ${platform} ${osVersion}`;
}

export class RuntimeMissingError extends Error {
  /** why: a runtime no download supplies may still be one the platform's own tools install, so advice can tell that from a request nothing meets. */
  readonly installableByHand: boolean = false;
  readonly downloadable: boolean;
  readonly component?: string;
  #beforeRemedy: string | undefined;

  constructor(
    readonly platform: Platform,
    readonly osVersion: string,
    options?:
      | { readonly downloadable?: false }
      | { readonly component: string; readonly downloadable?: false },
  ) {
    super(runtimeMissingFor(platform, osVersion));
    this.name = "RuntimeMissingError";
    if (options !== undefined && "component" in options) {
      this.downloadable = options.downloadable !== false;
      this.component = options.component;
    } else {
      this.downloadable = false;
    }
  }

  /** why: the next step a refusal gives for a component a download could supply, worded once for every driver and for leasing; a refusal with no component is left as it is. */
  withInstallHint(component: string | undefined = this.component): this {
    if (component !== undefined) {
      const joiner =
        this.message === runtimeMissingFor(this.platform, this.osVersion) ? ": " : ", or ";
      this.withRemedy(
        joiner,
        `install it with simlock component install ${this.platform} ${component}`,
      );
    }
    return this;
  }

  /** why: the one wording of the policy as the reason a download cannot supply the runtime; the daemon's seed refusal reads it here, not a copy (architecture rule 10). */
  static readonly DOWNLOADS_DISABLED =
    '(downloads are disabled by configuration: downloads.policy is "never")';

  /** why: a driver's own remedy for a download it cannot start (`--allow-download`) is kept apart from what the refusal says is missing, so `RuntimeMissingError.withDownloadsDisabled` can put the policy in the remedy's place. */
  withRemedy(joiner: string, remedy: string): this {
    this.#beforeRemedy ??= this.message;
    this.message += `${joiner}${remedy}`;
    return this;
  }

  /** why: a worker whose downloads policy is `never` refuses `component install` and a download, so the refusal gives that reason in place of the remedy it would otherwise end with; a refusal no download could supply is left as it is. */
  static withDownloadsDisabled(error: RuntimeMissingError): void {
    if (error.message.endsWith(RuntimeMissingError.DOWNLOADS_DISABLED)) return;
    if (error.downloadable || error.#beforeRemedy !== undefined) {
      error.message = `${error.#beforeRemedy ?? error.message} ${RuntimeMissingError.DOWNLOADS_DISABLED}`;
      error.#beforeRemedy = undefined;
    }
  }
}

export class UnsupportedRequestOptionError extends Error {
  constructor(
    readonly platform: Platform,
    readonly option: string,
  ) {
    super(`${platform} lease requests do not take ${option}`);
    this.name = "UnsupportedRequestOptionError";
  }
}

/** why: A refusal that carries its own message, where `UnsupportedRequestOptionError` builds a fixed one. */
export class BadDeviceRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadDeviceRequestError";
  }
}

/** why: A device booted with a lease's except list but a kept category's service is not running, or that could not be shown (ADR 0066 §2): the driver refuses the device rather than tell the lease it is on. */
export class KeptCategoriesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeptCategoriesError";
  }
}

export class UnknownModelError extends Error {
  readonly class: DeviceClass | undefined;
  readonly model: string | undefined;

  constructor(
    readonly platform: Platform,
    model: string | undefined,
    deviceClass?: DeviceClass,
  ) {
    super(
      deviceClass === undefined
        ? `Unknown ${platform} model: ${String(model)}`
        : `No ${platform} model of class ${deviceClass} is listed on this host; ` +
            `name one in ${platform}.defaultModels.${deviceClass}`,
    );
    this.name = "UnknownModelError";
    this.model = model;
    this.class = deviceClass;
  }
}

export class BootTimeoutError extends Error {
  /** why: `reason` is the driver's own message for a boot that failed rather than ran out of time. */
  constructor(
    readonly deviceId: string,
    readonly reason?: string,
  ) {
    super(
      reason === undefined
        ? `Timed out waiting for device to boot: ${deviceId}`
        : `Device failed to boot: ${deviceId}: ${reason}`,
    );
    this.name = "BootTimeoutError";
  }

  /** why: a timeout stays a plain timeout; any other failure carries the driver's own message. */
  static from(deviceId: string, error: unknown): BootTimeoutError {
    return new BootTimeoutError(
      deviceId,
      error instanceof BootTimeoutError || !(error instanceof Error) ? undefined : error.message,
    );
  }
}

export class DriverCrashError extends Error {
  /** why: a removal the engine answered and did not carry out (an image a container uses, a component still there after its removal) is no engine that gives no answer: the component stays, and the platform driver keeps the error as it is. */
  readonly answered: boolean;
  /** why: a download that broke part way: the wire answers `DOWNLOAD_FAILED`, since running the same command again may succeed. */
  readonly downloadFailed: boolean;

  constructor(
    message: string,
    options: { readonly answered?: boolean; readonly downloadFailed?: boolean } = {},
  ) {
    super(message);
    this.answered = options.answered === true;
    this.downloadFailed = options.downloadFailed === true;
    this.name = "DriverCrashError";
  }
}

/** why: a call a driver made to its backend's engine ended by its time limit: still a crash to every caller, but a removal of the engine's image reads it as an engine that does not answer (the platform driver), which a slow `create` or `stop` must not. */
export class DriverTimeoutError extends DriverCrashError {
  constructor(message: string) {
    super(message);
    this.name = "DriverTimeoutError";
  }
}

/**
 * why: thrown by a platform driver for any verb on a device of a backend that is not running (its
 * engine is down). Core and leasing treat it as a wait; `component install` and `component remove` answer it as
 * `CAPABILITY_MISSING` (`engineNotAnswering` in `daemon/dispatcher-components.ts`).
 */
export class BackendNotRunningError extends Error {
  constructor(
    readonly platform: Platform,
    readonly backend: string,
    readonly reason?: string,
  ) {
    super(
      reason === undefined
        ? `The ${backend} backend of ${platform} is not running`
        : `The ${backend} backend of ${platform} could not be read: ${reason}`,
    );
    this.name = "BackendNotRunningError";
  }
}

export class InsufficientDiskSpaceError extends Error {
  constructor(
    readonly platform: Platform,
    readonly requiredBytes: number,
    readonly availableBytes: number,
    action = `install a ${platform} component`,
  ) {
    super(
      `Not enough free disk space to ${action}: needs ~` +
        `${formatGibibytes(requiredBytes)} free, only ${formatGibibytes(availableBytes)} available`,
    );
    this.name = "InsufficientDiskSpaceError";
  }
}

function formatGibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

export class LicenseNotAcceptedError extends Error {
  constructor(
    readonly platform: Platform,
    readonly componentName: string,
  ) {
    super(`A license required to install ${componentName} for ${platform} is not accepted`);
    this.name = "LicenseNotAcceptedError";
  }
}

/**
 * why: two copies of a seed racing the same check of free space can each see enough and together
 * overfill the volume. One guard counts the bytes reserved but not released, per path, against the
 * space free now. The Android driver's copies use it; component installs are counted by core's
 * `InstallSpace`, per disk (ADR 0148 §6).
 *
 * `reserve` checks and records with no `await` in between, so two concurrent reservations against
 * the same path can never both be given the same space.
 */
export class DiskSpaceGuard {
  readonly #outstandingBytesByPath = new Map<string, number>();

  async reserve(
    filesystem: Pick<Filesystem, "diskFree">,
    platform: Platform,
    requiredBytes: number,
    path = ".",
    action?: string,
  ): Promise<() => void> {
    const availableBytes = await filesystem.diskFree(path);
    const outstandingBytes = this.#outstandingBytesByPath.get(path) ?? 0;
    const effectivelyAvailableBytes = availableBytes - outstandingBytes;
    if (effectivelyAvailableBytes < requiredBytes) {
      throw new InsufficientDiskSpaceError(
        platform,
        requiredBytes,
        Math.max(0, effectivelyAvailableBytes),
        action,
      );
    }
    this.#outstandingBytesByPath.set(path, outstandingBytes + requiredBytes);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.#outstandingBytesByPath.get(path) ?? 0) - requiredBytes;
      if (remaining <= 0) {
        this.#outstandingBytesByPath.delete(path);
      } else {
        this.#outstandingBytesByPath.set(path, remaining);
      }
    };
  }
}
