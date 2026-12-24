import type { Clock } from "../ports/clock/index.js";
import type { ProcessEntry } from "../ports/supervision/index.js";
import type {
  DeviceClass,
  DeviceMode,
  DeviceSpec,
  PhysicalClass,
  Platform,
  VirtualSpec,
} from "./device.js";
import {
  type ComponentInstallProgress,
  type ComponentFootprint,
  type ComponentInstallResult,
  type ComponentOffer,
  type ComponentReceipt,
  type ComponentRemoval,
  type ExactDeviceRequest,
  type DeviceDataTable,
  type Driver,
  type DriverCatalogEntry,
  type DriverCatalogImage,
  type ComponentServes,
  type DriverComponent,
  DriverCrashError,
  type DriverDevice,
  type DriverSource,
  type DriverEstimate,
  type DriverReality,
  type DriverRefusalReason,
  type InstalledComponent,
  type LegacyDevice,
  type NoComponents,
  type OfferedComponent,
  type ObservedRunState,
  type PassthroughCommand,
  PassthroughRefusedError,
  type PassthroughContext,
  isPhysicalDriverDevice,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type PhysicalInspection,
  type EnrolledPhysical,
  type PresentPhysical,
  type ReclaimResult,
  removeListedComponent,
  BadDeviceRequestError,
  RuntimeMissingError,
  UnknownModelError,
  uninstallPlan,
} from "./driver.js";
import type { AppFiles } from "./io/app-files/index.js";
import type { DeviceTcp } from "./io/tcp/index.js";
import type { DeviceInputFactory } from "./io/input/index.js";
import type { ScreenCapture } from "./io/screen/index.js";

export type FakeDriverOperation =
  | "resolveSpec"
  | "findComponent"
  | "availableComponents"
  | "componentFootprint"
  | "installComponent"
  | "provision"
  | "makeReady"
  | "nameForLease"
  | "reclaim"
  | "shutdown"
  | "destroy"
  | "listManaged"
  | "inspectPhysical"
  | "listPresentPhysical"
  | "listAttachedPhysical"
  | "listCatalog"
  | "listComponents"
  | "removeComponent"
  | "revalidateRoot"
  | "findLegacy"
  | "destroyLegacy"
  | "listSources"
  | "destroySource"
  | "saveSource";

export type DriverEstimateOperation = "provision" | "boot" | "reclaim";

export interface FakePhysicalDevice {
  readonly ids: readonly string[];
  readonly model?: string;
  readonly osVersion?: string;
  readonly class?: PhysicalClass;
  readonly apps?: readonly string[];
  readonly hardwareSerial?: string;
  /** why: I8/X16: the backend a platform driver would name on this phone's inspection; a phone that names none is a platform without backends (a fake given none reports none). */
  readonly backend?: string;
  readonly refusal?: { readonly reason: DriverRefusalReason; readonly message: string };
}

export interface FakeDriverCall {
  readonly arguments: readonly unknown[];
  readonly operation: FakeDriverOperation;
}

export type FakeDriverBackend = {
  readonly id: string;
  /** why: false for a backend that takes no image tag, as Redroid; the default is a backend that does. */
  readonly imageTags?: boolean;
} & Pick<
  FakeDriverOptions,
  "availableOsVersions" | "knownModels" | "modelRuntimes" | "servesNothing" | "tagOnlyRuntimes"
>;

export interface FakeDriverOptions {
  readonly availableOsVersions?: readonly string[];
  /** why: the image tag a device made for a request naming none really carries, which a saved source reports. */
  readonly defaultImageTag?: string;
  /** why: models whose resolve with an image tag is refused as a missing runtime, as a real driver refuses a misfit or an image built for another CPU. */
  readonly taggedRefusals?: readonly string[];
  readonly clock: Clock;
  readonly componentFootprint?: Omit<ComponentFootprint, "estimated"> & {
    readonly estimated?: boolean;
  };
  /** why: the backend and API level a component serves, by component id; a component not listed serves its own version on this fake's `backend`, and on none when it has none. */
  readonly componentServes?: Readonly<Record<string, { backend?: string; osVersion: string }>>;
  /** why: components whose install reserves no disk space, as a Docker image's does. */
  readonly componentsWithoutFootprint?: readonly string[];
  /** why: what an install could fetch, or why nothing; the fake says which are installed. Absent: the vendor lists nothing. */
  readonly offer?:
    | {
        readonly components: readonly Omit<OfferedComponent, "installed">[];
        readonly notices?: readonly string[];
      }
    | Extract<ComponentOffer, { readonly unavailable: NoComponents }>;
  readonly installProgress?: readonly number[];
  readonly keptBytes?: number;
  readonly componentSizes?: Readonly<Record<string, number>>;
  readonly foreignDevices?: Readonly<Record<string, number>>;
  readonly removalResidue?: string;
  readonly deviceRoot?: string;
  readonly estimateMs?: Partial<Record<DriverEstimateOperation, number>>;
  readonly fullCleanReclaimEstimateMs?: number;
  readonly mode?: DeviceMode | undefined;
  readonly slimmableOsVersions?: readonly string[];
  /** why: the categories this worker slims; a request's `except` naming another is refused at resolve, as the iOS driver does. Absent: every name is accepted. */
  readonly slimCategories?: readonly string[];
  /** why: what an iOS fake answers to `slimTurnsOff`, so a leasing test drives a need the worker turns off and one it does not; absent: false. */
  readonly slimTurnsOff?: boolean;
  /** why: what a fake answers to `saveRefusal`, so a test names a device whose save its driver refuses; absent: none is refused. */
  readonly saveRefusal?: (device: VirtualDriverDevice) => string | undefined;
  readonly knownModels?: readonly string[];
  readonly modelRuntimes?: Readonly<Record<string, readonly string[]>>;
  /** why: the levels the fake's catalog lists as tag-only per model (ADR 0118), which its resolve and a lease's level pick leave out for a request naming no tag. */
  readonly tagOnlyRuntimes?: Readonly<Record<string, readonly string[]>>;
  /** why: a backend that serves no request, as Redroid's `resolveSpec` for one it cannot take: it refuses each with a `RuntimeMissingError` that names no component. */
  readonly servesNothing?: boolean;
  readonly modelAliases?: Readonly<Record<string, readonly string[]>>;
  readonly defaultModels?: Readonly<Partial<Record<DeviceClass, readonly string[]>>>;
  readonly modelClasses?: Readonly<Record<string, DeviceClass>>;
  readonly images?: readonly DriverCatalogImage[];
  readonly customModels?: readonly string[];
  readonly modelDetails?: DriverCatalogEntry["modelDetails"];
  readonly latencyMs?: Partial<Record<FakeDriverOperation, number>>;
  readonly leaseEnvironment?: Readonly<Record<string, string>>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** why: absent by default, so two fakes in one catalog do not both answer to the same tool. */
  readonly passthroughTools?: readonly string[];
  readonly screenCapture?: ScreenCapture;
  readonly input?: DeviceInputFactory;
  readonly deviceTcp?: DeviceTcp;
  readonly appFiles?: AppFiles;
  readonly passthrough?: (
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ) => PassthroughCommand;
  readonly platform: Platform;
  /** why: the backend an Android fake's resolved specs name, as the real driver's does. */
  readonly backend?: string;
  /** why: the backends an Android fake runs, in the operator's order, each with its own catalog, as a platform driver of several answers; it replaces `backend`. */
  readonly backends?: readonly FakeDriverBackend[];
  /** why: the ids of backends taken off the operator's list that records still name, as a platform driver loads them. */
  readonly drainedBackends?: readonly string[];
  /** why: I5: the backend the platform declares as its default, as a platform driver of several backends does. */
  readonly defaultBackend?: string;
  /** why: false for a backend that takes no image tag; see `FakeDriverBackend.imageTags`. */
  readonly imageTags?: boolean;
  readonly legacyDevices?: Readonly<Record<string, LegacyDevice>>;
  readonly physicalDevices?: readonly FakePhysicalDevice[];
  /**
   * why: a real iOS simulator is addressed by its device id; set it to give a virtual device that
   * address, so a test can tell a virtual device from a phone by more than the id.
   */
  readonly addressIsDeviceId?: boolean;
}

/** why: an option left out stays absent, and one given is a set. */
function setOf<T>(values: readonly T[] | undefined): Set<T> | undefined {
  return values === undefined ? undefined : new Set(values);
}

/** why: each backend of a multi-backend fake is a fake of its own, with the catalog it names over the options they share. */
function backendFakesOf(options: FakeDriverOptions): Map<string, FakeDriver> {
  const { backends = [], ...single } = options;
  return new Map(
    backends.map(({ id, ...catalog }) => [
      id,
      new FakeDriver({ ...single, ...catalog, backend: id }),
    ]),
  );
}

export class FakeDriverUnknownDeviceError extends Error {
  constructor(readonly deviceId: string) {
    super(`Unknown fake driver device: ${deviceId}`);
    this.name = "FakeDriverUnknownDeviceError";
  }
}

export class FakeDriver implements Driver {
  readonly defaultBackend: string | undefined;
  readonly platform: Platform;
  readonly #defaultModels: FakeDriverOptions["defaultModels"];
  readonly deviceRoot: string;
  readonly #availableOsVersions: Set<string>;
  readonly #receipts: Map<string, ComponentReceipt>;
  #installCount = 0;
  readonly #install: Pick<
    FakeDriverOptions,
    | "componentFootprint"
    | "componentServes"
    | "componentsWithoutFootprint"
    | "componentSizes"
    | "foreignDevices"
    | "installProgress"
    | "keptBytes"
    | "offer"
    | "removalResidue"
  >;
  #holdInstalls = false;
  readonly #pendingInstalls: (() => void)[] = [];
  #holdRemovals = false;
  readonly #pendingRemovals: (() => void)[] = [];
  readonly #callCounts = new Map<FakeDriverOperation, number>();
  readonly #calls: FakeDriverCall[] = [];
  readonly #clock: Clock;
  readonly #estimateMs: FakeDriverOptions["estimateMs"];
  readonly #mode: DeviceMode | undefined;
  readonly #slimmableOsVersions: ReadonlySet<string>;
  readonly #backend: string | undefined;
  readonly #hasBackends: boolean;
  readonly #backendFakes: ReadonlyMap<string, FakeDriver>;
  readonly #drainedBackends: readonly string[];
  readonly #takesImageTags: boolean;
  readonly #slimCategories: ReadonlySet<string> | undefined;
  readonly #slimTurnsOff: boolean;
  readonly #saveRefusal: ((device: VirtualDriverDevice) => string | undefined) | undefined;
  readonly #fullCleanReclaimEstimateMs: number | undefined;
  readonly #failures = new Map<string, Error>();
  #hangMakeReady = false;
  #hangProvision = false;
  #sources: readonly DriverSource[] = [];
  readonly #deviceFiles = new Map<string, Map<string, string>>();
  readonly #deviceSpecs = new Map<string, VirtualSpec>();
  readonly #sourceFiles = new Map<string, ReadonlyMap<string, string>>();
  #nextSourceNumber = 1;
  readonly #knownModels: Set<string> | undefined;
  readonly #modelRuntimes: FakeDriverOptions["modelRuntimes"];
  readonly #tagOnlyRuntimes: FakeDriverOptions["tagOnlyRuntimes"];
  readonly #servesNothing: boolean;
  readonly #modelAliases: FakeDriverOptions["modelAliases"];
  readonly #modelClasses: FakeDriverOptions["modelClasses"];
  readonly #images: FakeDriverOptions["images"];
  readonly #defaultImageTag: string | undefined;
  readonly #taggedRefusals: ReadonlySet<string>;
  readonly #customModels: FakeDriverOptions["customModels"];
  readonly #modelDetails: FakeDriverOptions["modelDetails"];
  readonly #latencyMs: FakeDriverOptions["latencyMs"];
  readonly #leaseEnvironment: Readonly<Record<string, string>>;
  readonly #agentDeviceEnvironment: Readonly<Record<string, string>>;
  readonly passthroughTools: readonly string[] | undefined;
  readonly screenCapture: ScreenCapture | undefined;
  readonly input: DeviceInputFactory | undefined;
  readonly deviceTcp: DeviceTcp | undefined;
  readonly appFiles: AppFiles | undefined;
  readonly #passthrough: FakeDriverOptions["passthrough"];
  #nextDeviceNumber = 1;
  readonly #pendingMakeReady: (() => void)[] = [];
  readonly #devices = new Map<string, "provisioned" | "ready" | "shutdown">();
  readonly #destroyed = new Set<string>();
  readonly #legacyDevices: Map<string, LegacyDevice>;
  readonly #bootCounts = new Map<string, number>();
  readonly #addressIsDeviceId: boolean;
  #managedReality: DriverReality | undefined;
  #physicalDevices: readonly FakePhysicalDevice[] | undefined;
  readonly #presentPhysical = new Set<string>();
  readonly #absentReasons = new Map<string, "locked" | "untrusted" | "not-present">();
  readonly #presentOsVersions = new Map<string, string>();
  readonly #heldPresenceReads = new Set<string>();
  readonly #pendingPresenceReads: (() => void)[] = [];
  readonly #scriptedPhysicalDevices: FakeDriverOptions["physicalDevices"];

  constructor(options: FakeDriverOptions) {
    this.#addressIsDeviceId = options.addressIsDeviceId === true;
    this.#availableOsVersions = new Set(options.availableOsVersions ?? ["latest"]);
    this.#clock = options.clock;
    this.#estimateMs = options.estimateMs;
    this.#mode = options.mode;
    this.#backend = options.backend;
    this.#hasBackends = options.backend !== undefined || options.backends !== undefined;
    this.#drainedBackends = options.drainedBackends ?? [];
    this.#takesImageTags = options.imageTags !== false;
    this.#backendFakes = backendFakesOf(options);
    this.#slimmableOsVersions = new Set(options.slimmableOsVersions ?? []);
    this.#slimTurnsOff = options.slimTurnsOff === true;
    this.#saveRefusal = options.saveRefusal;
    this.#slimCategories = setOf(options.slimCategories);
    this.#fullCleanReclaimEstimateMs = options.fullCleanReclaimEstimateMs;
    this.#knownModels = setOf(options.knownModels);
    this.#modelRuntimes = options.modelRuntimes;
    this.#tagOnlyRuntimes = options.tagOnlyRuntimes;
    this.#servesNothing = options.servesNothing === true;
    this.#modelAliases = options.modelAliases;
    this.#modelClasses = options.modelClasses;
    this.#defaultModels = options.defaultModels;
    this.#images = options.images;
    this.#defaultImageTag = options.defaultImageTag;
    this.#taggedRefusals = new Set(options.taggedRefusals);
    this.#customModels = options.customModels;
    this.#modelDetails = options.modelDetails;
    this.#latencyMs = options.latencyMs;
    this.#leaseEnvironment = { ...options.leaseEnvironment };
    this.#agentDeviceEnvironment = { ...options.agentDeviceEnvironment };
    this.#legacyDevices = new Map(Object.entries({ ...options.legacyDevices }));
    this.passthroughTools = options.passthroughTools;
    this.screenCapture = options.screenCapture;
    this.input = options.input;
    this.deviceTcp = options.deviceTcp;
    this.appFiles = options.appFiles;
    this.#passthrough = options.passthrough;
    this.platform = options.platform;
    this.defaultBackend = options.defaultBackend;
    this.deviceRoot = options.deviceRoot ?? `/fake/${options.platform}`;
    this.#scriptedPhysicalDevices = options.physicalDevices;
    this.#install = options;
    this.#receipts = preinstalledReceipts(this.#availableOsVersions);
  }

  /** why: like the Android driver, whose ready emulator can be one adb no longer lists. */
  // fallow-ignore-next-line unused-class-member -- leasing reads it through the `Driver` interface (`acquisition-workflow.ts`).
  get confirmReadyBeforeGrant(): boolean {
    return this.platform === "android";
  }

  /** why: like the iOS driver, which renames a simulator after its lease's label; the Android fake has none. */
  // fallow-ignore-next-line unused-class-member -- leasing reads it through the `Driver` interface (`acquisition-workflow.ts`).
  get nameForLease(): Driver["nameForLease"] {
    if (this.platform !== "ios") return undefined;
    return async (device, label) => {
      await this.#beforeCall("nameForLease", device, label);
    };
  }

  slimTurnsOff(_needs: readonly string[]): boolean {
    return this.#slimTurnsOff;
  }

  // fallow-ignore-next-line unused-class-member -- core reads it through the `Driver` interface (`baselines.ts`).
  saveRefusal(device: VirtualDriverDevice): string | undefined {
    return this.#saveRefusal?.(device);
  }

  async componentFootprint(component: string): Promise<ComponentFootprint | undefined> {
    await this.#beforeCall("componentFootprint", component);
    if (this.#install.componentsWithoutFootprint?.includes(component) === true) return undefined;
    return {
      bytes: 0,
      estimated: false,
      path: this.deviceRoot,
      ...this.#install.componentFootprint,
    };
  }

  get calls(): readonly FakeDriverCall[] {
    return this.#calls.map((call) => ({ ...call, arguments: [...call.arguments] }));
  }

  get defaultModels(): Readonly<Partial<Record<DeviceClass, readonly string[]>>> {
    return this.#defaultModels ?? {};
  }

  async revalidateRoot(device?: DriverDevice): Promise<void> {
    await this.#beforeCall("revalidateRoot", ...(device === undefined ? [] : [device]));
  }

  async findLegacy(driverDeviceId: string): Promise<LegacyDevice | undefined> {
    await this.#beforeCall("findLegacy", driverDeviceId);
    return this.#legacyDevices.get(driverDeviceId);
  }

  async destroyLegacy(device: DriverDevice): Promise<void> {
    await this.#beforeCall("destroyLegacy", device);
    this.#legacyDevices.delete(device.deviceId);
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    await this.#beforeCall("resolveSpec", request);
    const backendFake = this.#backendFor(request.backend);
    if (backendFake !== undefined) return backendFake.resolveSpec(request);
    this.#assertMatchingPlatform(request.platform);
    this.#assertResolvable(request);

    const osVersion =
      request.imageTag === undefined
        ? this.#resolveUntaggedOsVersion(request)
        : this.#resolveTaggedOsVersion(request.osVersion, request.imageTag);

    return {
      model: request.model,
      osVersion,
      physical: false,
      platform: this.platform,
      ...this.#taggedFields(request),
      ...(request.mode === "slim" && this.#slimmableOsVersions.has(osVersion)
        ? { mode: "slim" as const }
        : {}),
    };
  }

  #taggedFields(request: ExactDeviceRequest): Pick<VirtualSpec, "backend" | "imageTag"> {
    return {
      ...(this.#backend === undefined ? {} : { backend: this.#backend }),
      ...(request.imageTag === undefined ? {} : { imageTag: request.imageTag }),
    };
  }

  #assertResolvable(request: ExactDeviceRequest): void {
    if (this.#servesNothing) throw new RuntimeMissingError(this.platform, "unserved");
    if (this.#knownModels !== undefined && !this.#knownModels.has(request.model)) {
      throw new UnknownModelError(this.platform, request.model);
    }
    this.#assertTaggedFits(request);
    const unknownCategory = request.except?.find((name) => !this.#slimCategories?.has(name));
    if (this.#slimCategories !== undefined && unknownCategory !== undefined) {
      throw new BadDeviceRequestError(`unknown slim category "${unknownCategory}"`);
    }
  }

  #assertTaggedFits(request: ExactDeviceRequest): void {
    if (request.imageTag !== undefined && this.#taggedRefusals.has(request.model)) {
      throw new RuntimeMissingError(this.platform, request.osVersion ?? "default");
    }
  }

  #resolveOsVersion(requested: string | undefined): string {
    const osVersion = requested ?? newestVersion(this.#availableOsVersions);
    if (osVersion === undefined) {
      throw new RuntimeMissingError(this.platform, "default", { component: "latest" });
    }
    if (!this.#availableOsVersions.has(osVersion)) {
      throw new RuntimeMissingError(this.platform, osVersion, { component: osVersion });
    }
    return osVersion;
  }

  /** why: ADR 0118: a request naming no tag never takes a level its catalog lists as tag-only for the model: no level is a refusal naming no component, an exact one a refusal a download of that level fixes; both carry the real driver's words (`system-images.ts`), so a caller of the fake sees the tag named. */
  #resolveUntaggedOsVersion(request: ExactDeviceRequest): string {
    const tagOnly = Object.hasOwn(this.#tagOnlyRuntimes ?? {}, request.model)
      ? (this.#tagOnlyRuntimes?.[request.model] ?? [])
      : [];
    const refuse = (error: RuntimeMissingError, where: string): RuntimeMissingError => {
      error.message = `No installed system image fits ${request.model}${where}: only automated test device images do; name one with --image-tag`;
      return error;
    };
    if (request.osVersion !== undefined) {
      if (tagOnly.includes(request.osVersion)) {
        throw refuse(
          new RuntimeMissingError(this.platform, request.osVersion, {
            component: request.osVersion,
          }),
          ` at Android ${request.osVersion}`,
        );
      }
      return this.#resolveOsVersion(request.osVersion);
    }
    const usable = newestVersion(
      new Set([...this.#availableOsVersions].filter((level) => !tagOnly.includes(level))),
    );
    if (usable === undefined && tagOnly.length > 0) {
      throw refuse(new RuntimeMissingError(this.platform, "default"), "");
    }
    return this.#resolveOsVersion(usable);
  }

  #resolveTaggedOsVersion(requested: string | undefined, imageTag: string): string {
    const tagged = new Set(
      (this.#images ?? []).filter((image) => image.tag === imageTag).map((image) => image.runtime),
    );
    const osVersion = requested ?? newestVersion(tagged);
    if (osVersion === undefined || !tagged.has(osVersion)) {
      throw new RuntimeMissingError(this.platform, osVersion ?? "default");
    }
    return osVersion;
  }

  async findComponent(component: string): Promise<InstalledComponent | undefined> {
    await this.#beforeCall("findComponent", component);
    return this.#installed(component);
  }

  async installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult> {
    await this.#beforeCall("installComponent", component);
    for (const percent of this.#install.installProgress ?? []) {
      options.onProgress({ percent, stage: "downloading" });
    }
    if (this.#holdInstalls) await this.#held(this.#pendingInstalls, options.signal);
    const version =
      component === "latest" ? (newestVersion(this.#availableOsVersions) ?? component) : component;
    const existing = this.#installed(version);
    if (existing !== undefined) return { ...existing, outcome: "already-installed" };
    this.#installCount += 1;
    const receipt = { install: String(this.#installCount), version };
    this.#availableOsVersions.add(version);
    this.#receipts.set(version, receipt);
    const { keptBytes } = this.#install;
    return {
      outcome: "installed",
      receipt,
      serves: this.#serves(version),
      version,
      ...(keptBytes === undefined ? {} : { keptBytes }),
    };
  }

  async availableComponents(): Promise<ComponentOffer> {
    await this.#beforeCall("availableComponents");
    const { offer } = this.#install;
    if (offer === undefined) {
      return { unavailable: { code: "nothing-listed", reason: "The fake vendor lists nothing" } };
    }
    if ("unavailable" in offer) return offer;
    return {
      components: offer.components.map((component) => ({
        ...component,
        installed: this.#installed(component.version) !== undefined,
      })),
      notices: offer.notices ?? [],
      path: this.#install.componentFootprint?.path ?? this.deviceRoot,
    };
  }

  async listComponents(
    // why: the fake lists the same whatever it is asked; the argument lets a test see what a caller asked.
    _options?: Parameters<Driver["listComponents"]>[0],
  ): Promise<readonly DriverComponent[]> {
    await this.#beforeCall("listComponents");
    return this.#listedComponents();
  }

  async removeComponent(
    receipt: ComponentReceipt,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentRemoval> {
    await this.#beforeCall("removeComponent", receipt);
    return removeListedComponent({
      list: async () => this.#listedComponents(),
      platform: this.platform,
      receipt,
      remove: async ({ version }) => {
        if (this.#holdRemovals) await this.#held(this.#pendingRemovals, options.signal);
        this.#availableOsVersions.delete(version);
        this.#receipts.delete(version);
        const residue = this.#install.removalResidue;
        return residue === undefined ? {} : { residue };
      },
    });
  }

  holdRemovals(): void {
    this.#holdRemovals = true;
  }

  releaseRemovals(): void {
    this.#holdRemovals = false;
    for (const resolve of this.#pendingRemovals.splice(0)) resolve();
  }

  #listedComponents(): readonly DriverComponent[] {
    return [...this.#availableOsVersions].flatMap((version): DriverComponent[] => {
      const installed = this.#installed(version);
      if (installed === undefined) return [];
      const sizeBytes = this.#install.componentSizes?.[version];
      return [
        {
          ...installed,
          foreignDevices: this.#install.foreignDevices?.[version] ?? 0,
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
        },
      ];
    });
  }

  holdInstalls(): void {
    this.#holdInstalls = true;
  }

  releaseInstalls(): void {
    this.#holdInstalls = false;
    for (const resolve of this.#pendingInstalls.splice(0)) resolve();
  }

  #serves(version: string): ComponentServes {
    return (
      this.#install.componentServes?.[version] ?? {
        ...(this.#backend === undefined ? {} : { backend: this.#backend }),
        osVersion: version,
      }
    );
  }

  #installed(version: string): InstalledComponent | undefined {
    const receipt = this.#receipts.get(version);
    return this.#availableOsVersions.has(version) && receipt !== undefined
      ? { receipt: { ...receipt }, serves: this.#serves(version), version }
      : undefined;
  }

  #held(pending: (() => void)[], signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      pending.push(resolve);
      signal.addEventListener("abort", () => reject(abortReason(signal)), { once: true });
    });
  }

  #addressOf(deviceId: string, bootCount: number): string {
    return this.#addressIsDeviceId ? deviceId : addressFor(deviceId, bootCount);
  }

  /** why: a fake device's process is any one whose command names its driver device id; the topmost of them is its root. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    const named = processes.filter((entry) => entry.command.includes(device.deviceId));
    const roots = named.filter((entry) => !named.some((other) => other.pid === entry.ppid));
    return roots.length === 1 ? roots[0]?.pid : undefined;
  }

  async listSources(): Promise<readonly DriverSource[]> {
    await this.#beforeCall("listSources");
    return [...this.#sources];
  }

  async destroySource(sourceId: string): Promise<void> {
    await this.#beforeCall("destroySource", sourceId);
    this.#sources = this.#sources.filter((source) => source.id !== sourceId);
    this.#sourceFiles.delete(sourceId);
  }

  async saveSource(
    device: VirtualDriverDevice,
  ): Promise<{ sourceId: string; sizeBytes: number; imageTag?: string }> {
    await this.#beforeCall("saveSource", device);
    this.#requireDevice(device);
    const spec = this.#deviceSpecs.get(device.deviceId);
    if (spec === undefined) throw new Error(`No spec recorded for ${device.deviceId}`);
    this.#devices.set(device.deviceId, "shutdown");
    this.#managedReality = removeManagedProcess(this.#managedReality, device.deviceId);
    const files = new Map(this.#deviceFiles.get(device.deviceId));
    const sizeBytes = [...files.values()].reduce((total, content) => total + content.length, 0);
    const imageTag = spec.imageTag ?? this.#defaultImageTag;
    const sourceId = `fake-source-${String(this.#nextSourceNumber)}`;
    this.#nextSourceNumber += 1;
    this.#sourceFiles.set(sourceId, files);
    this.#sources = [
      ...this.#sources,
      {
        id: sourceId,
        kind: "baseline",
        model: spec.model,
        osVersion: spec.osVersion,
        ...(imageTag === undefined ? {} : { imageTag }),
        sizeBytes,
      },
    ];
    return { sourceId, sizeBytes, ...(imageTag === undefined ? {} : { imageTag }) };
  }

  /** why: a test hook that puts a file on a device, so a saved source can be shown to carry it. */
  writeDeviceFile(deviceId: string, path: string, content: string): void {
    const files = this.#deviceFiles.get(deviceId) ?? new Map<string, string>();
    files.set(path, content);
    this.#deviceFiles.set(deviceId, files);
  }

  /** why: a test hook that reads a file off a device, so a copy made from a source can be shown to carry the source's files. */
  deviceFile(deviceId: string, path: string): string | undefined {
    return this.#deviceFiles.get(deviceId)?.get(path);
  }

  /** why: what a saved source holds, for a test to compare with what the device held. */
  // fallow-ignore-next-line unused-class-member -- tests read it on fakes their test-* helpers build.
  sourceFiles(sourceId: string): ReadonlyMap<string, string> | undefined {
    return this.#sourceFiles.get(sourceId);
  }

  async provision(
    spec: VirtualSpec,
    options?: { readonly source?: string; readonly signal?: AbortSignal },
  ): Promise<DriverDevice> {
    await this.#beforeCall("provision", spec);
    if (this.#hangProvision) {
      this.#hangProvision = false;
      await this.#heldUntilAborted(options?.signal);
    }
    this.#assertMatchingPlatform(spec.platform);

    const deviceId = `fake-${this.platform}-${this.#nextDeviceNumber}`;
    this.#nextDeviceNumber += 1;
    this.#deviceSpecs.set(deviceId, spec);
    this.#devices.set(deviceId, "provisioned");
    if (options?.source !== undefined) {
      const files = this.#sourceFiles.get(options.source);
      if (files === undefined) throw new Error(`No source ${options.source}`);
      this.#deviceFiles.set(deviceId, new Map(files));
    }

    return {
      address: this.#addressOf(deviceId, 0),
      deviceId,
      driverData: { fakeDeviceId: deviceId },
    };
  }

  async makeReady(
    device: DriverDevice,
    options: {
      readonly purpose: "prepare" | "recover" | "confirm";
      readonly mode: DeviceMode;
      readonly except?: readonly string[];
      readonly needs?: readonly string[];
      readonly label?: string;
    },
  ): Promise<DriverDevice> {
    await this.#beforeCall("makeReady", device, options);
    // why: both real drivers fail the boot of a device they deleted with DriverCrashError: simctl calls it an invalid device, and the emulator exits.
    if (this.#destroyed.has(device.deviceId)) {
      throw new DriverCrashError(`Fake ${this.platform} device ${device.deviceId} was destroyed`);
    }
    this.#requireDevice(device);

    if (this.#hangMakeReady) {
      await new Promise<void>((resolve) => {
        this.#pendingMakeReady.push(resolve);
      });
    }

    this.#devices.set(device.deviceId, "ready");
    const bootCount = (this.#bootCounts.get(device.deviceId) ?? 0) + 1;
    this.#bootCounts.set(device.deviceId, bootCount);
    return {
      address: this.#addressOf(device.deviceId, bootCount),
      deviceId: device.deviceId,
      driverData: device.driverData,
      ...this.#reportedMode(options),
    };
  }

  #reportedMode(options: {
    readonly purpose: "prepare" | "recover" | "confirm";
    readonly mode: DeviceMode;
  }): {
    readonly mode?: DeviceMode;
  } {
    if (this.#mode !== undefined) return { mode: this.#mode };
    if (this.#slimmableOsVersions.size === 0) return {};
    return { mode: options.mode === "slim" && options.purpose === "prepare" ? "slim" : "full" };
  }

  async reclaim(
    device: DriverDevice,
    options: { readonly clean: "standard" | "full" },
  ): Promise<ReclaimResult> {
    await this.#beforeCall("reclaim", device, options);
    if (isPhysicalDriverDevice(device)) return this.#reclaimPhysical(device);
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  #reclaimPhysical(device: PhysicalDriverDevice): ReclaimResult {
    const scripted = (this.#physicalDevices ?? this.#scriptedPhysicalDevices ?? []).find(
      (candidate) => candidate.ids.includes(device.deviceId),
    );
    const plan = uninstallPlan(scripted?.apps ?? [], device.enrolledApps);
    return { missingApps: plan.missing, state: "ready", strategy: "uninstall" };
  }

  reclaimStrategy(
    device: DriverDevice,
    _options: { readonly clean: "standard" | "full" },
  ): "uninstall" {
    if (isPhysicalDriverDevice(device)) return "uninstall";
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  async shutdown(device: DriverDevice): Promise<void> {
    await this.#beforeCall("shutdown", device);
    this.#requireDevice(device);
    this.#devices.set(device.deviceId, "shutdown");
    this.#managedReality = removeManagedProcess(this.#managedReality, device.deviceId);
  }

  async destroy(device: DriverDevice): Promise<void> {
    await this.#beforeCall("destroy", device);
    this.#requireDevice(device);
    this.#devices.delete(device.deviceId);
    this.#destroyed.add(device.deviceId);
    this.#deviceFiles.delete(device.deviceId);
    this.#managedReality = removeManagedDevice(this.#managedReality, device.deviceId);
  }

  async listManaged(): Promise<DriverReality> {
    await this.#beforeCall("listManaged");
    if (this.#managedReality !== undefined) {
      return cloneReality(this.#managedReality);
    }
    const devices = [...this.#devices.entries()].map(([deviceId, status]) => ({
      address: this.#addressOf(deviceId, this.#bootCounts.get(deviceId) ?? 0),
      deviceId,
      driverData: { fakeDeviceId: deviceId },
      runState: runStateFor(status),
    }));
    // why: both real drivers list every running device of theirs as a process too.
    return {
      devices,
      processes: devices
        .filter((device) => device.runState === "running")
        .map(({ runState: _runState, ...device }) => device),
    };
  }

  setPhysicalDevices(devices: readonly FakePhysicalDevice[]): void {
    this.#physicalDevices = devices;
  }

  async listPresentPhysical(
    enrolled: readonly EnrolledPhysical[],
  ): Promise<readonly PresentPhysical[]> {
    await this.#beforeCall("listPresentPhysical", enrolled);
    if (enrolled.some(({ driverDeviceId }) => this.#heldPresenceReads.has(driverDeviceId))) {
      await new Promise<void>((resolve) => {
        this.#pendingPresenceReads.push(resolve);
      });
    }
    return enrolled.map(({ driverDeviceId }) => {
      if (this.#presentPhysical.has(driverDeviceId)) {
        return {
          driverDeviceId,
          osVersion: this.#presentOsVersions.get(driverDeviceId) ?? "1.0",
          present: true,
        };
      }
      return {
        driverDeviceId,
        present: false,
        reason: this.#absentReasons.get(driverDeviceId) ?? "not-present",
      };
    });
  }

  async listAttachedPhysical(): Promise<readonly string[]> {
    await this.#beforeCall("listAttachedPhysical");
    const devices = this.#physicalDevices ?? this.#scriptedPhysicalDevices ?? [];
    const attached = devices
      .filter((device) =>
        device.ids.some((id) => {
          const reason = this.#absentReasons.get(id);
          return this.#presentPhysical.has(id) || reason === "locked" || reason === "untrusted";
        }),
      )
      .map((device) => device.ids[0])
      .filter((id) => id !== undefined);
    return [...new Set(attached)].sort();
  }

  setPhysicalPresence(
    driverDeviceId: string,
    present: boolean,
    detail: {
      readonly reason?: "locked" | "untrusted" | "not-present";
      readonly osVersion?: string;
    } = {},
  ): void {
    if (present) this.#presentPhysical.add(driverDeviceId);
    else this.#presentPhysical.delete(driverDeviceId);
    this.#absentReasons.set(driverDeviceId, detail.reason ?? "not-present");
    if (detail.osVersion === undefined) this.#presentOsVersions.delete(driverDeviceId);
    else this.#presentOsVersions.set(driverDeviceId, detail.osVersion);
  }

  holdPresenceReads(...driverDeviceIds: readonly string[]): void {
    for (const id of driverDeviceIds) this.#heldPresenceReads.add(id);
  }

  releasePresenceReads(): void {
    this.#heldPresenceReads.clear();
    for (const resolve of this.#pendingPresenceReads.splice(0)) resolve();
  }

  async inspectPhysical(id: string): Promise<PhysicalInspection> {
    await this.#beforeCall("inspectPhysical", id);
    const scripted = this.#physicalDevices ?? this.#scriptedPhysicalDevices ?? [];
    const device = scripted.find((candidate) => candidate.ids.includes(id));
    if (device === undefined) {
      return { enrollable: false, message: `${id} is not connected`, reason: "not-connected" };
    }
    if (device.refusal !== undefined) return { enrollable: false, ...device.refusal };
    return readPhysical(device, id);
  }

  /** why: a fake given backends (even none) answers as a driver of several would; one given none has no backends at all, like iOS. */
  get backends(): Driver["backends"] {
    if (!this.#hasBackends) return undefined;
    return () => this.#backendIds();
  }

  #backendIds(): readonly string[] {
    if (this.#backendFakes.size > 0) return [...this.#backendFakes.keys()];
    return this.#backend === undefined ? [] : [this.#backend];
  }

  backendTakesImageTags(backend: string): boolean {
    const own = this.#backendFakes.get(backend);
    return own === undefined ? this.#takesImageTags : own.#takesImageTags;
  }

  drainedBackends(): readonly string[] {
    return this.#drainedBackends;
  }

  /** why: a fake of several backends sends a request to the one it names, else to the first, as a platform driver does. */
  #backendFor(id: string | undefined): FakeDriver | undefined {
    if (this.#backendFakes.size === 0) return undefined;
    return this.#backendFakes.get(id ?? this.#backendIds()[0]!);
  }

  async listCatalog(options?: {
    readonly fresh?: boolean;
    readonly backend?: string;
  }): Promise<DriverCatalogEntry> {
    await this.#beforeCall("listCatalog");
    const backendFake = this.#backendFor(options?.backend);
    if (backendFake !== undefined) return backendFake.listCatalog();
    const runtimes = [...this.#availableOsVersions].sort(compareVersions);
    const models = this.#knownModels === undefined ? [] : [...this.#knownModels];
    return {
      defaultRuntime: newestVersion(this.#availableOsVersions),
      ...(this.#images === undefined ? {} : { images: [...this.#images] }),
      ...(this.#customModels === undefined ? {} : { customModels: [...this.#customModels] }),
      ...(this.#modelDetails === undefined ? {} : { modelDetails: { ...this.#modelDetails } }),
      ...(this.#slimCategories === undefined ? {} : { slimCategories: [...this.#slimCategories] }),
      ...(this.#tagOnlyRuntimes === undefined
        ? {}
        : { tagOnlyRuntimes: { ...this.#tagOnlyRuntimes } }),
      modelAliases: { ...this.#modelAliases },
      modelClasses: { ...this.#modelClasses },
      modelRuntimes: Object.fromEntries(
        models.map((model) => [model, [...(this.#modelRuntimes?.[model] ?? runtimes)]]),
      ),
      models,
      runtimes,
    };
  }

  estimate(estimate: DriverEstimate, spec: DeviceSpec): number {
    if (estimate.operation !== "reclaim") return this.#estimateMs?.[estimate.operation] ?? 0;
    return this.#reclaimEstimate(estimate.clean, spec);
  }

  #reclaimEstimate(clean: "standard" | "full", spec: DeviceSpec): number {
    if (spec.physical) return PHYSICAL_RECLAIM_ESTIMATE_MS;
    if (clean === "full") return this.#fullCleanReclaimEstimateMs ?? this.#estimateMs?.reclaim ?? 0;
    return this.#estimateMs?.reclaim ?? 0;
  }

  virtualLeaseEnvironment(): Readonly<Record<string, string>> {
    return this.#leaseEnvironment;
  }

  agentDeviceEnvironment(): Readonly<Record<string, string>> {
    return this.#agentDeviceEnvironment;
  }

  // why: both real drivers name a phone in its lease's environment, and give it none of a virtual device's.
  leaseEnvironment(device: DriverDevice): Readonly<Record<string, string>> {
    if (!isPhysicalDriverDevice(device)) return this.#leaseEnvironment;
    return this.platform === "ios"
      ? { SIMLOCK_DEVICE_UDID: device.deviceId }
      : { ANDROID_ADB_SERVER_PORT: "5037", ANDROID_SERIAL: device.deviceId };
  }

  async passthrough(
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand> {
    if (this.#passthrough === undefined) {
      throw new PassthroughRefusedError(tool, "Fake driver builds no passthrough command");
    }
    return await Promise.resolve(this.#passthrough(tool, device, args, context));
  }

  failOn(operation: FakeDriverOperation, callNumber: number, error: Error): void {
    this.#failures.set(failureKey(operation, callNumber), error);
  }

  /** why: holds the next `provision` call only, until its `signal` aborts, and for ever without one; later calls pass. */
  hangProvision(): void {
    this.#hangProvision = true;
  }

  hangMakeReady(): void {
    this.#hangMakeReady = true;
  }

  releaseMakeReady(): void {
    this.#hangMakeReady = false;
    for (const resolve of this.#pendingMakeReady.splice(0)) {
      resolve();
    }
  }

  setSources(sources: readonly DriverSource[]): void {
    this.#sources = sources;
  }

  /**
   * why: Stages what `listManaged` reports. Everything passed in is reported back, name and
   * all: a real driver answers from what sits inside the root it owns, so a double that
   * screened entries by prefix would be modelling ownership Simlock stopped inferring
   * (safety rule 8).
   */
  setManagedReality(reality: DriverReality): void {
    this.#managedReality = cloneReality(reality);
    for (const device of reality.devices) {
      this.#devices.set(device.deviceId, statusFor(device.runState));
    }
    for (const device of reality.processes) {
      if (!this.#devices.has(device.deviceId)) {
        this.#devices.set(device.deviceId, "ready");
      }
    }
  }

  async #beforeCall(operation: FakeDriverOperation, ...arguments_: unknown[]): Promise<void> {
    this.#calls.push({ arguments: arguments_, operation });
    const callNumber = (this.#callCounts.get(operation) ?? 0) + 1;
    this.#callCounts.set(operation, callNumber);
    await this.#delay(this.#latencyMs?.[operation] ?? 0);

    const failure = this.#failures.get(failureKey(operation, callNumber));
    if (failure !== undefined) {
      throw failure;
    }
  }

  #assertMatchingPlatform(platform: Platform): void {
    if (platform !== this.platform) {
      throw new Error(`Fake ${this.platform} driver cannot handle ${platform} requests`);
    }
  }

  #heldUntilAborted(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((_resolve, reject) => {
      if (signal?.aborted === true) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }

  #delay(milliseconds: number): Promise<void> {
    if (milliseconds === 0) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.#clock.setTimer(milliseconds, resolve);
    });
  }

  #requireDevice(device: DriverDevice): void {
    if (!this.#devices.has(device.deviceId)) {
      throw new FakeDriverUnknownDeviceError(device.deviceId);
    }
  }
}

/** why: One 30 s read limit plus one 60 s uninstall limit: what the real physical drivers will answer. */
const PHYSICAL_RECLAIM_ESTIMATE_MS = 90_000;

function preinstalledReceipts(versions: ReadonlySet<string>): Map<string, ComponentReceipt> {
  return new Map([...versions].map((version) => [version, { preinstalled: version }]));
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Install aborted");
}

function addressFor(deviceId: string, bootCount: number): string {
  return `${deviceId}-addr-${bootCount}`;
}

function runStateFor(status: "provisioned" | "ready" | "shutdown"): ObservedRunState {
  switch (status) {
    case "ready":
      return "running";
    case "shutdown":
    // why: a device no boot has started is stopped to both real drivers: a new simulator is `Shutdown`, a new AVD has no emulator.
    case "provisioned":
      return "stopped";
  }
}

function statusFor(runState: ObservedRunState): "provisioned" | "ready" | "shutdown" {
  switch (runState) {
    case "running":
      return "ready";
    case "stopped":
      return "shutdown";
    case "transitioning":
      return "provisioned";
  }
}

function cloneReality(reality: DriverReality): DriverReality {
  return {
    ...reality,
    devices: reality.devices.map((device) => ({ ...device })),
    processes: reality.processes.map((device) => ({ ...device })),
  };
}

function removeManagedDevice(
  reality: DriverReality | undefined,
  deviceId: string,
): DriverReality | undefined {
  if (reality === undefined) return undefined;
  return { ...reality, devices: reality.devices.filter((device) => device.deviceId !== deviceId) };
}

function removeManagedProcess(
  reality: DriverReality | undefined,
  deviceId: string,
): DriverReality | undefined {
  if (reality === undefined) return undefined;
  return {
    ...reality,
    processes: reality.processes.filter((device) => device.deviceId !== deviceId),
  };
}

function failureKey(operation: FakeDriverOperation, callNumber: number): string {
  return `${operation}:${callNumber}`;
}

function newestVersion(versions: ReadonlySet<string>): string | undefined {
  return [...versions].sort(compareVersions).at(-1);
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }

  return left.localeCompare(right);
}

function readPhysical(device: FakePhysicalDevice, id: string): PhysicalInspection {
  return {
    apps: [...(device.apps ?? [])],
    class: device.class ?? "phone",
    driverDeviceId: device.ids[0] ?? id,
    enrollable: true,
    ...(device.backend === undefined ? {} : { backend: device.backend }),
    model: device.model ?? "Fake Phone",
    osVersion: device.osVersion ?? "1.0",
    ...(device.hardwareSerial === undefined ? {} : { hardwareSerial: device.hardwareSerial }),
  };
}

export const fakeDeviceDataTable: DeviceDataTable = {
  migrations: [
    "CREATE TABLE fake_device_data (device_id TEXT PRIMARY KEY, fake_device_id TEXT NOT NULL) STRICT",
  ],
  name: "fake-device-data",
  read(database, deviceId) {
    const row = database
      .prepare("SELECT fake_device_id FROM fake_device_data WHERE device_id = ?")
      .get(deviceId);
    if (row === undefined) throw new Error(`No fake driver data for device ${deviceId}`);
    return { fakeDeviceId: row.fake_device_id };
  },
  version: 1,
  write(database, deviceId, driverData) {
    const data = driverData as Record<string, unknown> | null | undefined;
    const fakeDeviceId = data?.fakeDeviceId;
    if (typeof fakeDeviceId !== "string" || Object.keys(data ?? {}).length !== 1) {
      throw new Error(`Invalid fake driver data for device ${deviceId}`);
    }
    database
      .prepare(
        `INSERT INTO fake_device_data (device_id, fake_device_id) VALUES (?, ?)
         ON CONFLICT (device_id) DO UPDATE SET fake_device_id = excluded.fake_device_id`,
      )
      .run(deviceId, fakeDeviceId);
  },
};
