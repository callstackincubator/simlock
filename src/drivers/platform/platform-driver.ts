import {
  BackendNotRunningError,
  BackendRejectedError,
  type BackendModule,
  type BackendRejection,
  ComponentNotOwnedError,
  type ComponentReceipt,
  type DeviceSpec,
  type Driver,
  DriverCrashError,
  type DriverDevice,
  type DriverEstimate,
  type DriverReality,
  DriverTimeoutError,
  type InstalledComponent,
  type ExactDeviceRequest,
  type PassthroughContext,
  PassthroughRefusedError,
  type PhysicalDriverDevice,
  type PhysicalInspection,
  type Platform,
  type PlatformBackend,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import { ProcessSpawnError } from "../../ports/process/index.js";
import type { ProcessEntry } from "../../ports/supervision/index.js";
import { stableError } from "../../shared/stable-error/index.js";
import { BackendSupervisor, type BackendStarter } from "./backend-supervisor.js";
import { mergeBackendCatalogs, PHONES_ONLY_CATALOG } from "./catalog-merge.js";
import {
  routedAppFiles,
  routedDeviceTcp,
  routedInput,
  routedScreenCapture,
  type ChannelOwner,
} from "./platform-channels.js";

type AnyDevice = VirtualDriverDevice | PhysicalDriverDevice;

/** why: ADR 0131 I4: what the platform's driver owns itself and lends to its backends, whichever backends run. */
export interface PlatformDriverShared {
  readonly deviceRoot: string;
  readonly revalidateRoot: () => Promise<void>;
  readonly defaultModels: Driver["defaultModels"];
  readonly passthroughTools?: Driver["passthroughTools"];
  /** why: a passthrough call that names no device is the platform's, not a backend's. */
  readonly passthrough?: Driver["passthrough"];
  readonly virtualLeaseEnvironment: Driver["virtualLeaseEnvironment"];
  readonly toolVersions?: Driver["toolVersions"];
  readonly advisories?: Driver["advisories"];
  /** why: fixed per platform: Android confirms a ready device before it is granted. */
  readonly confirmReadyBeforeGrant?: boolean;
  /** why: what only the platform can end, such as Android's adb server; runs after every backend's own `dispose`. */
  readonly dispose?: () => Promise<void>;
}

export interface PlatformDriverOptions<Services> {
  readonly platform: Platform;
  readonly clock: Clock;
  /** why: every backend module this build knows; the driver uses those of its platform. */
  readonly modules: readonly BackendModule<Services>[];
  /** why: the ids of the virtual backends the operator listed, in routing order. */
  readonly listed: readonly string[];
  /** why: ADR 0102 §4: the ids that records or baselines name; each loads as drained when it is not listed. */
  readonly recorded: readonly string[];
  readonly services: Services;
  readonly shared: PlatformDriverShared;
  readonly logger?: Logger;
  readonly onRejected?: (payload: BackendRejection["payload"]) => void;
  readonly onStarted?: (backend: string) => void;
  readonly onDrainedStarted?: (backend: string) => void;
}

/** why: ADR 0131 §4: one lookup of the platform's declared default, so no caller names a backend. */
function defaultModuleOf<Services>(
  platform: Platform,
  modules: readonly BackendModule<Services>[],
): BackendModule<Services> | undefined {
  return modules.find(
    (module) => module.definition.default === true && module.definition.platform === platform,
  );
}

function writeBackend<Device extends { readonly backend?: string | undefined }>(
  device: Device,
  backend: string,
): Device {
  return device.backend === backend ? device : { ...device, backend };
}

/**
 * why: ADR 0131 §1: the platform's one driver. It names every verb of `Driver` and says where each goes: the device's own backend, the default backend, or the one that owns a component or a source. It holds no code for a particular backend and never compares an id with a name.
 */
class PlatformDriver<Services> implements Driver {
  readonly #platform: Platform;
  readonly #modules: ReadonlyMap<string, BackendModule<Services>>;
  readonly #order: readonly string[];
  readonly #listed: ReadonlySet<string>;
  readonly #defaultId: string | undefined;
  readonly #supervisor: BackendSupervisor;
  readonly #shared: PlatformDriverShared;
  readonly #logger: Logger | undefined;
  /** why: ids that records name and no module is registered under: their devices are unreadable for good, never gone. */
  readonly #unknownRecorded: readonly string[];
  readonly #recorded: ReadonlySet<string>;
  readonly platform: Platform;
  readonly defaultModels: Driver["defaultModels"];
  readonly deviceRoot: string;
  readonly defaultBackend: string | undefined;
  readonly confirmReadyBeforeGrant?: boolean;
  readonly passthroughTools: Driver["passthroughTools"];
  readonly screenCapture: Driver["screenCapture"];
  readonly input: Driver["input"];
  readonly deviceTcp: Driver["deviceTcp"];
  readonly appFiles: Driver["appFiles"];
  readonly nameForLease: Driver["nameForLease"];
  readonly slimTurnsOff: Driver["slimTurnsOff"];
  settlesSeedsEarly?: boolean;
  ensureSeed?: NonNullable<Driver["ensureSeed"]>;
  settleSeed?: NonNullable<Driver["settleSeed"]>;
  needsSeedMake?: NonNullable<Driver["needsSeedMake"]>;
  defaultSeedImageTag?: NonNullable<Driver["defaultSeedImageTag"]>;

  constructor(
    options: PlatformDriverOptions<Services>,
    modules: readonly BackendModule<Services>[],
    supervisor: BackendSupervisor,
  ) {
    this.#platform = options.platform;
    this.#modules = new Map(modules.map((module) => [module.definition.id, module]));
    this.#order = modules.map((module) => module.definition.id);
    this.#listed = new Set(options.listed);
    this.#defaultId = defaultModuleOf(options.platform, modules)?.definition.id;
    this.#supervisor = supervisor;
    this.#shared = options.shared;
    this.#logger = options.logger;
    this.#recorded = new Set(options.recorded);
    this.#unknownRecorded = options.recorded.filter(
      (id) => !this.#modules.has(id) && !this.#listed.has(id),
    );
    this.platform = options.platform;
    this.defaultModels = options.shared.defaultModels;
    this.deviceRoot = options.shared.deviceRoot;
    this.defaultBackend = this.#defaultId;
    this.passthroughTools = options.shared.passthroughTools;
    if (options.shared.confirmReadyBeforeGrant !== undefined) {
      this.confirmReadyBeforeGrant = options.shared.confirmReadyBeforeGrant;
    }
    const owners = this.#loaded().map((entry) => entry.backend);
    const channels = this.#channels(owners);
    this.screenCapture = channels.screenCapture;
    this.input = channels.input;
    this.deviceTcp = channels.deviceTcp;
    this.appFiles = channels.appFiles;
    const virtual = owners.flatMap((backend) =>
      backend.virtual === undefined ? [] : [backend.virtual],
    );
    if (virtual.some((part) => part.nameForLease !== undefined)) {
      this.nameForLease = async (device, label) =>
        this.#guarded(device.backend ?? this.#defaultId ?? "", async () =>
          this.#channelsBackend(device)?.virtual?.nameForLease?.(device, label),
        );
    }
    if (virtual.some((part) => part.slimTurnsOff !== undefined)) {
      this.slimTurnsOff = (needs) =>
        this.#running().some((entry) => entry.backend.virtual?.slimTurnsOff?.(needs) === true);
    }
    this.offerSeeds();
  }

  /** why: called again whenever a backend starts, since one that was down at the start may be the first that keeps seeds, and core reads these verbs at each use. */
  offerSeeds(): void {
    // why: seeds are made and settled by a backend that runs; the one loaded only to clean up (the default, or a recorded id) makes none, though its sources stay listed and destroyed.
    const seeds = this.#running().flatMap((entry) =>
      entry.backend.virtual?.sources?.seeds === undefined
        ? []
        : [entry.backend.virtual.sources.seeds],
    );
    if (seeds.length > 0) {
      if (seeds.some((seed) => seed.settlesEarly === true)) this.settlesSeedsEarly = true;
      this.ensureSeed = async (spec) =>
        this.#guarded(this.#idOf(spec), async () => this.#seedsOf(spec).ensure(spec));
      this.needsSeedMake = async (spec) =>
        this.#guarded(
          this.#idOf(spec),
          async () => (await this.#seedsOfOrNone(spec))?.needsMake(spec) ?? false,
        );
      this.defaultSeedImageTag = async (spec) =>
        this.#guarded(this.#idOf(spec), async () =>
          (await this.#seedsOfOrNone(spec))?.defaultImageTag?.(spec),
        );
      if (seeds.some((seed) => seed.settle !== undefined)) {
        this.settleSeed = async (sourceId, settle) => {
          const owner = await this.#sourceOwner(sourceId);
          const settleOf = owner.sources.seeds?.settle;
          if (settleOf === undefined)
            throw new Error(`No ${this.#platform} backend settles ${sourceId}`);
          return this.#guarded(owner.id, async () => settleOf(sourceId, settle));
        };
      }
    }
  }

  // why: the lookups below read the supervisor at each call, so a backend that starts or stops later is read as it is now.

  #running(): readonly { readonly id: string; readonly backend: PlatformBackend }[] {
    return this.#supervisor.entries();
  }

  /** why: a backend that runs, else the drained one loaded for cleanup; the drained default backend of a worker that does not list it answers here. */
  #loaded(): readonly { readonly id: string; readonly backend: PlatformBackend }[] {
    const running = this.#supervisor.entries();
    const drained = this.#supervisor
      .drainedEntries()
      .filter((entry) => !running.some((own) => own.id === entry.id));
    return [...running, ...drained];
  }

  #runningBackend(id: string): PlatformBackend | undefined {
    return this.#supervisor.entries().find((entry) => entry.id === id)?.backend;
  }

  #loadedBackend(id: string | undefined): PlatformBackend | undefined {
    return this.#loaded().find((entry) => entry.id === id)?.backend;
  }

  /** why: the backend a component's module answers through: its running one, and the default's drained one too, which is what lets a worker that does not list it still install, list and remove its images. */
  #componentBackendOf(module: BackendModule<Services>): PlatformBackend | undefined {
    const id = module.definition.id;
    return (
      this.#runningBackend(id) ??
      (module.definition.default === true ? this.#loadedBackend(id) : undefined)
    );
  }

  /** why: a drained backend serves the verbs of the devices it made (their lease's end included) and makes none; the default backend listed and rejected serves none of its devices, which are unreadable. */
  #deviceBackendOf(id: string | undefined): PlatformBackend {
    const wanted = id ?? this.#defaultId;
    if (wanted === undefined)
      throw new Error(`The ${this.#platform} driver has no default backend`);
    const backend =
      this.#runningBackend(wanted) ??
      (this.#listed.has(wanted) ? undefined : this.#loadedBackend(wanted));
    if (backend === undefined) throw new BackendNotRunningError(this.#platform, wanted);
    return backend;
  }

  /** why: a device's channels are a read that must not throw: a device of a backend that is neither running nor loaded drained has none. A backend loaded drained answers too, the default backend listed and rejected included, whose devices its verbs refuse as unreadable. */
  #channelsBackend(device: AnyDevice): PlatformBackend | undefined {
    if (device.physical) return this.#physicalOf(device.backend);
    const id = device.backend ?? this.#defaultId;
    return id === undefined ? undefined : this.#loadedBackend(id);
  }

  /** why: a backend that makes devices and runs now makes this one. */
  #makerOf(id: string | undefined): PlatformBackend {
    const wanted = id ?? this.#defaultId;
    if (wanted === undefined)
      throw new Error(`The ${this.#platform} driver has no default backend`);
    const backend = this.#runningBackend(wanted);
    if (backend?.virtual === undefined) throw new BackendNotRunningError(this.#platform, wanted);
    return backend;
  }

  #virtualOf(id: string | undefined): NonNullable<PlatformBackend["virtual"]> {
    return this.#virtualOfBackend(this.#deviceBackendOf(id), id);
  }

  #virtualOfBackend(
    backend: PlatformBackend,
    id: string | undefined,
  ): NonNullable<PlatformBackend["virtual"]> {
    if (backend.virtual === undefined) {
      throw new BackendNotRunningError(this.#platform, id ?? this.#defaultId ?? "");
    }
    return backend.virtual;
  }

  /** why: the running physical backends, in the order they were given. */
  #physical(): readonly { readonly id: string; readonly backend: PlatformBackend }[] {
    return this.#running().filter((entry) => entry.backend.physical !== undefined);
  }

  /** why: a physical device is its backend's, else the platform's first physical backend. */
  #physicalOf(id: string | undefined): PlatformBackend | undefined {
    const physical = this.#physical();
    return (physical.find((entry) => entry.id === id) ?? physical[0])?.backend;
  }

  #physicalOrThrow(id: string | undefined): NonNullable<PlatformBackend["physical"]> {
    return this.#physicalEntryOrThrow(id).backend.physical!;
  }

  #physicalEntryOrThrow(id: string | undefined): {
    readonly id: string;
    readonly backend: PlatformBackend;
  } {
    const physical = this.#physical();
    const entry = physical.find((own) => own.id === id) ?? physical[0];
    if (entry === undefined) {
      throw new Error(`This worker has no ${this.#platform} backend for physical devices`);
    }
    return entry;
  }

  #ownerOf(device: AnyDevice): PlatformBackend {
    if (!device.physical) return this.#deviceBackendOf(device.backend);
    const backend = this.#physicalOf(device.backend);
    if (backend === undefined) {
      throw new Error(`This worker has no ${this.#platform} backend for physical devices`);
    }
    return backend;
  }

  #channels(
    owners: readonly ChannelOwner[],
  ): Pick<Driver, "screenCapture" | "input" | "deviceTcp" | "appFiles"> {
    const route = (device: AnyDevice): ChannelOwner => this.#ownerOf(device);
    const channelsOf = (device: AnyDevice): ChannelOwner | undefined =>
      this.#channelsBackend(device);
    const readiness = owners.find((owner) => owner.screenCapture !== undefined)?.screenCapture;
    return {
      appFiles: owners.some((owner) => owner.appFiles !== undefined)
        ? routedAppFiles(channelsOf)
        : undefined,
      deviceTcp: owners.some((owner) => owner.deviceTcp !== undefined)
        ? routedDeviceTcp(this.#platform, route, owners, channelsOf)
        : undefined,
      input: owners.some((owner) => owner.input !== undefined) ? routedInput(route) : undefined,
      screenCapture: readiness === undefined ? undefined : routedScreenCapture(route, readiness),
    };
  }

  /** why: the ids of the virtual backends that run, in the operator's order. */
  backends(): readonly string[] {
    return this.#running()
      .filter((entry) => this.#modules.get(entry.id)?.definition.virtual !== undefined)
      .map((entry) => entry.id);
  }

  /** why: ADR 0102 §4: the ids loaded for cleanup only, whether or not their engine answered. */
  drainedBackends(): readonly string[] {
    // why: the default backend is loaded drained on every worker, and is a "drained" backend only where a record names it and the list does not.
    return [
      ...[
        ...this.#supervisor.drainedEntries().map((entry) => entry.id),
        ...this.#supervisor.drainedNotRunning(),
      ].filter((id) => this.#recorded.has(id) && !this.#listed.has(id)),
      ...this.#unknownRecorded,
    ];
  }

  /** why: ADR 0102 §5: whether a lease request may name an image tag on this running backend. */
  backendTakesImageTags(backend: string): boolean {
    return (
      this.#runningBackend(backend) !== undefined &&
      this.#modules.get(backend)?.definition.virtual?.imageTags === true
    );
  }

  async revalidateRoot(): Promise<void> {
    return this.#shared.revalidateRoot();
  }

  /** why: I14: the noun the device's own backend declares for it; a phone without a backend, or a backend that declares none, is worded by its platform. */
  deviceNoun(device: VirtualDriverDevice | PhysicalDriverDevice): string | undefined {
    const id = device.backend ?? (device.physical ? undefined : this.#defaultId);
    return id === undefined ? undefined : this.#modules.get(id)?.definition.deviceNoun;
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    const maker = this.#makerOf(request.backend);
    const id = request.backend ?? this.#defaultId!;
    return writeBackend(
      await this.#guarded(id, async () => maker.virtual!.resolveSpec(request)),
      id,
    );
  }

  /** why: the refusal it words names no backend, so the default one answers, which every worker loads. */
  async oldestRuntime(model: string): Promise<string | undefined> {
    const id = this.#defaultId;
    if (id === undefined) return undefined;
    return this.#guarded(id, async () => this.#loadedBackend(id)?.virtual?.oldestRuntime?.(model));
  }

  async provision(spec: VirtualSpec, options?: Parameters<Driver["provision"]>[1]) {
    const maker = this.#makerOf(spec.backend);
    const id = spec.backend ?? this.#defaultId!;
    return writeBackend(
      await this.#guarded(id, async () => maker.virtual!.provision(spec, options)),
      id,
    );
  }

  async makeReady(device: VirtualDriverDevice, options: Parameters<Driver["makeReady"]>[1]) {
    const id = device.backend ?? this.#defaultId!;
    return writeBackend(
      await this.#whileItsEngineAnswers(id, async (backend) =>
        this.#virtualOfBackend(backend, id).makeReady(device, options),
      ),
      id,
    );
  }

  async shutdown(device: VirtualDriverDevice) {
    const id = device.backend ?? this.#defaultId!;
    return this.#whileItsEngineAnswers(id, async (backend) =>
      this.#virtualOfBackend(backend, id).shutdown(device),
    );
  }

  async destroy(device: VirtualDriverDevice) {
    const id = device.backend ?? this.#defaultId!;
    return this.#whileItsEngineAnswers(id, async (backend) =>
      this.#virtualOfBackend(backend, id).destroy(device),
    );
  }

  /** why: B36: an engine that stops between two checks fails the verb with `BackendRejectedError`; the backend is out of service from then on and the verb is `BackendNotRunningError`, which leaves a lease's end `reclaiming` for `resumeBackend` instead of quarantining the device. */
  async #whileItsEngineAnswers<Result>(
    id: string,
    run: (backend: PlatformBackend) => Promise<Result>,
  ): Promise<Result> {
    return this.#guarded(id, async () => run(this.#deviceBackendOf(id)));
  }

  /** why: ADR 0131 I1: `BackendRejectedError` from any verb means the engine is gone, so the one place every verb goes through takes the backend out of service at once and answers `BackendNotRunningError`, whichever verb said it. */
  async #guarded<Result>(id: string, run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      this.#supervisor.markDown(id, error);
      throw new BackendNotRunningError(this.#platform, id);
    }
  }

  async listManaged(): Promise<DriverReality> {
    // why: ADR 0102 §7: unreadable is not gone. Who answers and who does not are read together before the first await, so a backend that starts or stops during the listing is read as it was when the listing began.
    const readable = this.#loaded().filter(
      (entry) => entry.backend.virtual !== undefined && this.#readableForDevices(entry.id),
    );
    const unreadable = this.#order.filter(
      (id) =>
        this.#modules.get(id)?.definition.virtual !== undefined &&
        !readable.some((entry) => entry.id === id) &&
        this.#isLoadedByPlatform(id),
    );
    const settled = await Promise.allSettled(
      readable.map((entry) => entry.backend.virtual!.listManaged()),
    );
    const failures: { readonly id: string; readonly error: unknown }[] = [];
    for (const [index, result] of settled.entries()) {
      if (result.status !== "rejected") continue;
      const id = readable[index]!.id;
      // why: a backend whose engine does not answer is not running from this call on, not at the next 30 s check; that is no failure to list.
      if (result.reason instanceof BackendRejectedError)
        this.#supervisor.markDown(id, result.reason);
      else failures.push({ error: result.reason, id });
    }
    // why: B12: a listing that read nothing and failed is no empty answer: a backend whose engine stopped beside it does not make it one.
    if (failures.length > 0 && settled.every((result) => result.status === "rejected")) {
      throw failures[0]!.error;
    }
    for (const failure of failures) {
      this.#logger?.warn("A backend could not list its devices", {
        backend: failure.id,
        error: stableError(failure.error),
        platform: this.#platform,
      });
    }
    // why: a listed device names the backend that listed it, so a verb on it (an orphan's purge) goes to that backend and not to the default.
    const readings = settled.flatMap((result, index) =>
      result.status === "fulfilled" ? [named(result.value, readable[index]!.id)] : [],
    );
    const notAnswering = readable
      .filter((_, index) => settled[index]!.status === "rejected")
      .map((entry) => entry.id);
    return {
      devices: readings.flatMap((reading) => reading.devices),
      processes: readings.flatMap((reading) => reading.processes),
      unreadableBackends: [...new Set([...notAnswering, ...unreadable, ...this.#unknownRecorded])],
    };
  }

  /** why: a backend whose devices a listing may read: running, or drained when the operator did not list it. */
  #readableForDevices(id: string): boolean {
    return (
      this.#runningBackend(id) !== undefined ||
      (!this.#listed.has(id) && this.#loadedBackend(id) !== undefined)
    );
  }

  /** why: an id the platform loads at all (listed, or loaded drained), so that its absence is unreadable and never gone. */
  #isLoadedByPlatform(id: string): boolean {
    const starters = this.#supervisor.notRunning().concat(this.#supervisor.drainedNotRunning());
    return starters.includes(id) || this.#listed.has(id);
  }

  async listCatalog(options?: Parameters<Driver["listCatalog"]>[0]) {
    if (options?.backend !== undefined) {
      const maker = this.#makerOf(options.backend);
      return this.#guarded(options.backend, async () => maker.virtual!.listCatalog(options));
    }
    const makers = this.#running().flatMap((entry) =>
      entry.backend.virtual === undefined ? [] : [{ id: entry.id, virtual: entry.backend.virtual }],
    );
    if (makers.length === 0) return PHONES_ONLY_CATALOG;
    const settled = await Promise.allSettled(
      makers.map(async (maker) =>
        this.#guarded(maker.id, async () => maker.virtual.listCatalog(options)),
      ),
    );
    const answered = settled.filter((result) => result.status === "fulfilled");
    if (answered.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
    return mergeBackendCatalogs(answered.map((result) => result.value));
  }

  estimate(
    estimate: DriverEstimate & { readonly operation: "boot"; readonly device: DriverDevice },
    spec: DeviceSpec,
  ): number | Promise<number>;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number | Promise<number> {
    // why: an estimate is only a number, and status and doctor ask it of a device whose backend is not running: the default backend answers it then, instead of failing the read.
    const owner = spec.physical
      ? this.#physicalOrThrow(undefined)
      : this.#estimatingPart(estimate, spec);
    return estimateOn(owner, estimate, spec);
  }

  #estimatingPart(
    estimate: DriverEstimate,
    spec: DeviceSpec,
  ): NonNullable<PlatformBackend["virtual"]> {
    const named = estimate.operation === "boot" ? estimate.device?.backend : undefined;
    const id = named ?? spec.backend ?? this.#defaultId;
    const virtual = (this.#loadedBackend(id) ?? this.#loadedBackend(this.#defaultId))?.virtual;
    if (virtual === undefined) throw new BackendNotRunningError(this.#platform, id ?? "");
    return virtual;
  }

  /** why: a read that must not throw: a device of a backend not running, or of one without `cpuRoot`, has no root. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    const id = device.backend ?? this.#defaultId;
    return (id === undefined ? undefined : this.#loadedBackend(id))?.virtual?.cpuRoot?.(
      device,
      processes,
    );
  }

  leaseEnvironment(device: AnyDevice) {
    return this.#ownerOf(device).leaseEnvironment(device);
  }

  virtualLeaseEnvironment() {
    return this.#shared.virtualLeaseEnvironment();
  }

  agentDeviceEnvironment() {
    return Object.assign(
      {},
      ...this.#loaded().map((entry) => entry.backend.virtual?.agentDeviceEnvironment?.() ?? {}),
    ) as Readonly<Record<string, string>>;
  }

  // why: Components: a component is the backend's that recognises its id (ADR 0131 I3); an id no other backend owns is the default's.

  #moduleOwning(
    match: (module: BackendModule<Services>) => boolean,
  ): BackendModule<Services> | undefined {
    const modules = this.#order.map((id) => this.#modules.get(id)!);
    return (
      modules.find((module) => module.definition.default !== true && match(module)) ??
      modules.find(
        (module) =>
          module.definition.default === true && module.definition.virtual?.components !== undefined,
      )
    );
  }

  #ownerOfComponent(component: string): BackendModule<Services> | undefined {
    return this.#moduleOwning(
      (module) => module.definition.virtual?.components?.owns(component) === true,
    );
  }

  /** why: a component's backend answers while it runs; the default backend's also while it is drained, which is what lets a worker that does not list it still install, list and remove its images. A backend that does not run refuses its component as unknown, with the same ids. */
  #componentsOf(module: BackendModule<Services>, component: string) {
    const id = module.definition.id;
    const backend = this.#componentBackendOf(module);
    if (backend?.virtual?.components === undefined) {
      // why: ADR 0131 I4: a component of a backend this worker lists is "not running"; one it does not list is unknown, in the backend's own words.
      if (this.#listed.has(id) || module.unknownComponent === undefined) {
        throw new BackendNotRunningError(this.#platform, id);
      }
      throw module.unknownComponent(component);
    }
    return { backend, components: backend.virtual.components };
  }

  async findComponent(...args: Parameters<Driver["findComponent"]>) {
    const [component] = args;
    const owner = this.#ownerOfComponent(component);
    if (owner === undefined) return undefined;
    const id = owner.definition.id;
    const { components } = this.#componentsOf(owner, component);
    const found = await this.#guarded(id, async () => components.find(...args));
    return found === undefined ? undefined : servedBy(found, id);
  }

  componentServes(component: string) {
    const owner = this.#ownerOfComponent(component);
    const components = owner?.definition.virtual?.components;
    if (owner === undefined || components === undefined) return { osVersion: component };
    return owner.definition.default === true
      ? { osVersion: components.versionOf(component) }
      : { backend: owner.definition.id, osVersion: components.versionOf(component) };
  }

  async installComponent(...args: Parameters<Driver["installComponent"]>) {
    const owner = this.#ownerOfComponent(args[0]);
    if (owner === undefined) throw new Error(`No ${this.#platform} backend installs ${args[0]}`);
    const id = owner.definition.id;
    const { components } = this.#componentsOf(owner, args[0]);
    return servedBy(await this.#guarded(id, async () => components.install(...args)), id);
  }

  /** why: an image of an engine lives on the engine's disk, so such a component reserves none; the default backend's decides for its own. */
  async componentFootprint(...args: Parameters<Driver["componentFootprint"]>) {
    const owner = this.#ownerOfComponent(args[0]);
    if (owner === undefined) return undefined;
    const backend =
      this.#runningBackend(owner.definition.id) ?? this.#loadedBackend(owner.definition.id);
    return backend?.virtual?.components?.footprint(...args);
  }

  /** why: ADR 0148 §1: the default backend's images only: another backend's list and sizes belong to its engine (ADR 0102). A platform that cannot say rejects, never an empty offer. */
  async availableComponents(...args: Parameters<Driver["availableComponents"]>) {
    const owner = this.#moduleOwning(() => false);
    const available = owner && this.#componentBackendOf(owner)?.virtual?.components?.available;
    if (owner === undefined || available === undefined) {
      throw new Error(`No ${this.#platform} backend says what it could install`);
    }
    return this.#guarded(owner.definition.id, async () => available(...args));
  }

  async listComponents(options: Parameters<Driver["listComponents"]>[0] = {}) {
    const { component, partial } = options;
    return component === undefined
      ? this.#listAll(partial === true)
      : this.#listOwnersOf(component);
  }

  /** why: unreadable is not gone: a removal reads only the backend that owns the component's id. While that backend is listed but its engine is down or unreadable, the removal rejects with `BackendNotRunningError` at every call; while this worker does not run it (not listed, or drained) it is the unknown-component refusal of `installComponent`, never an empty listing, which would read as "not installed". */
  async #listOwnersOf(component: string) {
    const owner = this.#ownerOfComponent(component);
    if (owner === undefined) return [];
    const id = owner.definition.id;
    if (
      this.#runningBackend(id) === undefined &&
      this.#listed.has(id) &&
      owner.definition.default !== true
    ) {
      throw new BackendNotRunningError(this.#platform, id);
    }
    const { backend, components } = this.#componentsOf(owner, component);
    return this.#whileItAnswers(id, backend, async () =>
      (await components.list()).map((listed) => servedBy(listed, id)),
    );
  }

  /** why: a display listing (`partial`) keeps what the default backend lists and leaves out only an engine's, and says why; a listing that is not `partial` rejects while an engine cannot be read. */
  async #listAll(partial: boolean) {
    const modules = this.#order
      .map((id) => this.#modules.get(id)!)
      .filter((module) => module.definition.virtual?.components !== undefined)
      .sort(
        (left, right) =>
          Number(right.definition.default === true) - Number(left.definition.default === true),
      );
    const lists = [];
    for (const module of modules) lists.push(await this.#listOf(module, partial));
    return lists.flat();
  }

  async #listOf(module: BackendModule<Services>, partial: boolean) {
    const id = module.definition.id;
    const backend = this.#componentBackendOf(module);
    const components = backend?.virtual?.components;
    if (backend === undefined || components === undefined) {
      if (!partial && (module.definition.default === true || this.#listed.has(id))) {
        throw new BackendNotRunningError(this.#platform, id);
      }
      return [];
    }
    try {
      return (await components.list()).map((listed) => servedBy(listed, id));
    } catch (error: unknown) {
      return this.#componentsUnreadable(id, backend, error, partial);
    }
  }

  /** why: a backend without an engine fails as it does; one with an engine that cannot be read is out of service from this call on, and a display listing leaves it out. */
  #componentsUnreadable(id: string, backend: PlatformBackend, error: unknown, partial: boolean) {
    if (error instanceof BackendRejectedError) this.#supervisor.markDown(id, error);
    if (backend.check === undefined) throw error;
    if (!partial) throw error;
    if (!(error instanceof BackendRejectedError)) {
      this.#logger?.warn("A driver could not list its installed components", {
        error: stableError(error),
        platform: this.#platform,
      });
    }
    return [];
  }

  /** why: a receipt names its owner: the backend whose definition recognises it, else the default's. */
  async removeComponent(receipt: ComponentReceipt, options: { readonly signal: AbortSignal }) {
    const owner = this.#moduleOwning(
      (module) => module.definition.virtual?.components?.ownsReceipt(receipt) === true,
    );
    if (owner === undefined)
      throw new ComponentNotOwnedError(
        this.#platform,
        "No backend of this worker owns that component",
      );
    const id = owner.definition.id;
    const running = this.#componentBackendOf(owner);
    if (running?.virtual?.components === undefined)
      throw new BackendNotRunningError(this.#platform, id);
    return this.#whileItAnswers(id, running, async () =>
      running.virtual!.components!.remove(receipt, options),
    );
  }

  /** why: a call that reaches a backend with an engine answers `BackendNotRunningError` unless the engine said something about the component itself (`ComponentNotOwnedError`, `ComponentInUseError`, or a `DriverCrashError` marked `answered`) or the failure is a bug of ours. A known engine failure or a time limit also takes the backend out of service; any other engine failure names its first line and leaves the backend serving leases. A backend with no engine to check answers as it does. */
  async #whileItAnswers<Result>(
    id: string,
    backend: PlatformBackend,
    run: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await this.#guarded(id, run);
    } catch (error: unknown) {
      if (error instanceof BackendNotRunningError || backend.check === undefined) throw error;
      if (error instanceof DriverTimeoutError) {
        this.#supervisor.markDown(
          id,
          new BackendRejectedError("engine-unreachable", error.message),
        );
        throw new BackendNotRunningError(this.#platform, id);
      }
      if (error instanceof DriverCrashError && error.answered) throw error;
      if (error instanceof DriverCrashError || error instanceof ProcessSpawnError) {
        throw new BackendNotRunningError(this.#platform, id, error.message.split("\n")[0]);
      }
      throw error;
    }
  }

  // why: Sources and seeds: a source is the backend's that owns it, whatever the order of the operator's list (ADR 0102 §3).

  /** why: the backends that keep sources and that this worker loads (listed, named by a record, or the default), read while they run or are drained: one that cannot load makes its sources unreadable, never gone. A registered backend that is none of these holds no source of this worker. */
  #sourceBackends(): readonly {
    readonly id: string;
    readonly sources: NonNullable<NonNullable<PlatformBackend["virtual"]>["sources"]>;
  }[] {
    return this.#order.flatMap((id) => {
      const module = this.#modules.get(id)!;
      if (module.definition.virtual === undefined || module.saveRefusal !== undefined) return [];
      const loaded =
        this.#listed.has(id) || this.#recorded.has(id) || module.definition.default === true;
      if (!loaded) return [];
      const sources = this.#virtualOf(id).sources;
      return sources === undefined ? [] : [{ id, sources }];
    });
  }

  /** why: a source is the backend's that says it made it, else the one whose listing names it (a leftover folder no row names, which `doctor --purge-orphans` destroys through its owner); one that none claims or lists is refused, never handed to the first backend, which would destroy or settle another backend's source. */
  async #sourceOwner(sourceId: string) {
    const backends = this.#sourceBackends();
    const made = backends.find((entry) => entry.sources.owns(sourceId));
    if (made !== undefined) return made;
    for (const entry of backends) {
      const listed = await this.#guarded(entry.id, async () => entry.sources.list());
      if (listed.some((source) => source.id === sourceId)) return entry;
    }
    throw new Error(`No ${this.#platform} backend holds the source ${sourceId}`);
  }

  async listSources() {
    const lists = await Promise.all(
      this.#sourceBackends().map(async (entry) =>
        this.#guarded(entry.id, async () => entry.sources.list()),
      ),
    );
    return lists.flat();
  }

  async destroySource(sourceId: string) {
    const owner = await this.#sourceOwner(sourceId);
    return this.#guarded(owner.id, async () => owner.sources.destroy(sourceId));
  }

  async saveSource(device: VirtualDriverDevice) {
    const id = device.backend ?? this.#defaultId!;
    const sources = this.#virtualOf(device.backend).sources;
    if (sources === undefined) throw new Error(`This device's backend keeps no baselines`);
    return this.#guarded(id, async () => sources.save(device));
  }

  saveRefusal(device: VirtualDriverDevice): string | undefined {
    const id = device.backend ?? this.#defaultId;
    return id === undefined ? undefined : this.#modules.get(id)?.saveRefusal;
  }

  #idOf(spec: VirtualSpec): string {
    return spec.backend ?? this.#defaultId ?? "";
  }

  /** why: a spec's seeds are its backend's; one whose backend keeps none has no seed to make or to tag. */
  async #seedsOfOrNone(spec: VirtualSpec) {
    const id = spec.backend ?? this.#defaultId;
    return id === undefined ? undefined : this.#loadedBackend(id)?.virtual?.sources?.seeds;
  }

  #seedsOf(spec: VirtualSpec) {
    const seeds = this.#virtualOf(spec.backend).sources?.seeds;
    if (seeds === undefined) throw new Error(`This device's backend keeps no seeds`);
    return seeds;
  }

  // why: phones and every other physical device are the physical parts of their backends.

  async reclaim(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    if (!device.physical) throw new DriverCrashError("virtual devices are not reclaimed");
    const owner = this.#physicalEntryOrThrow(device.backend);
    return this.#guarded(owner.id, async () => owner.backend.physical!.reclaim(device, options));
  }

  reclaimStrategy(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    if (!device.physical) throw new DriverCrashError("virtual devices are not reclaimed");
    return this.#physicalOrThrow(device.backend).reclaimStrategy(device, options);
  }

  /** why: ADR 0131 I4: the first enrollable answer, else the first refusal. */
  async inspectPhysical(id: string): Promise<PhysicalInspection> {
    const physical = this.#physical();
    if (physical.length === 0) this.#physicalOrThrow(undefined);
    let refusal: PhysicalInspection | undefined;
    for (const entry of physical) {
      const inspection = await this.#guarded(entry.id, async () =>
        entry.backend.physical!.inspect(id),
      );
      if (inspection.enrollable) return writeBackend(inspection, entry.id);
      refusal ??= inspection;
    }
    return refusal!;
  }

  async listPresentPhysical(enrolled: Parameters<Driver["listPresentPhysical"]>[0]) {
    const physical = this.#physical();
    if (physical.length === 0) return [];
    // why: ADR 0131 I4: each backend is asked for its own phones, by the entry's backend; an entry that names none, or one this worker does not have, goes to the first physical backend, so every enrolled phone is asked about.
    const known = new Set(physical.map((entry) => entry.id));
    const owner = (entry: { readonly backend?: string }) =>
      entry.backend !== undefined && known.has(entry.backend) ? entry.backend : physical[0]!.id;
    const answers = await Promise.all(
      physical.map(async (entry) => {
        const own = enrolled.filter((phone) => owner(phone) === entry.id);
        if (own.length === 0) return [];
        return this.#guarded(entry.id, async () => entry.backend.physical!.listPresent(own));
      }),
    );
    return answers.flat();
  }

  /** why: every physical backend's list joined, sorted, each id once; a backend that cannot read fails the call, never an empty list. */
  async listAttachedPhysical() {
    const lists = await Promise.all(
      this.#physical().map(async (entry) =>
        this.#guarded(entry.id, async () => entry.backend.physical!.listAttached()),
      ),
    );
    return [...new Set(lists.flat())].sort();
  }

  async passthrough(
    tool: string,
    device: AnyDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ) {
    // why: a tool picks the driver, so a lease of the other platform reaches this one; its device's backend is none of ours, and the platform refuses it by name.
    const foreign = context?.platform !== undefined && context.platform !== this.#platform;
    const owner = device === undefined || foreign ? this.#shared : this.#ownerOf(device);
    if (owner.passthrough === undefined) {
      throw new PassthroughRefusedError(
        tool,
        "this device's backend builds no passthrough command",
      );
    }
    return owner.passthrough(tool, device, args, context);
  }

  async findLegacy(driverDeviceId: string) {
    for (const entry of this.#loaded()) {
      const found = await this.#guarded(entry.id, async () =>
        entry.backend.virtual?.findLegacy?.(driverDeviceId),
      );
      if (found !== undefined) return found;
    }
    return undefined;
  }

  async destroyLegacy(device: VirtualDriverDevice) {
    const id = device.backend ?? this.#defaultId!;
    const virtual = this.#virtualOf(device.backend);
    return this.#guarded(id, async () => virtual.destroyLegacy?.(device));
  }

  async advisories() {
    const own = (await this.#shared.advisories?.()) ?? [];
    // why: `doctor` has always shown what concerns the phones before what concerns the virtual devices.
    const entries = [...this.#loaded()].sort(
      (left, right) =>
        Number(right.backend.physical !== undefined) - Number(left.backend.physical !== undefined),
    );
    const backends = await Promise.all(
      entries.map(async (entry) => (await entry.backend.advisories?.()) ?? []),
    );
    return [...own, ...backends.flat()];
  }

  async toolVersions() {
    return this.#shared.toolVersions?.() ?? [];
  }

  async dispose() {
    this.#supervisor.stop();
    // why: every backend that was started, not only the ones answering: the default backend started drained beside its listed twin is a second object with its own resources.
    for (const backend of new Set(this.#supervisor.started())) await backend.dispose?.();
    return this.#shared.dispose?.();
  }
}

/** why: the boot estimate names its device and the others do not, which the overloads of `estimate` keep apart. */
function estimateOn(
  owner: { readonly estimate: Driver["estimate"] },
  estimate: DriverEstimate,
  spec: DeviceSpec,
): number | Promise<number> {
  return estimate.operation === "boot" && estimate.device !== undefined
    ? owner.estimate({ ...estimate, device: estimate.device, operation: "boot" }, spec)
    : owner.estimate(estimate, spec);
}

/** why: ADR 0131 I1: the platform driver, never the backend, writes the backend's id on a component, so the removal check counts the devices of that backend and level whatever the backend wrote. */
function servedBy<Component extends InstalledComponent>(
  component: Component,
  backend: string,
): Component {
  return component.serves.backend === backend
    ? component
    : { ...component, serves: { ...component.serves, backend } };
}

function named(reading: DriverReality, backend: string): DriverReality {
  const own = <Device extends DriverDevice>(device: Device): Device => writeOwn(device, backend);
  return {
    ...reading,
    devices: reading.devices.map(own),
    processes: reading.processes.map(own),
  };
}

function writeOwn<Device extends DriverDevice>(device: Device, backend: string): Device {
  return device.backend === undefined ? { ...device, backend } : device;
}

/**
 * why: ADR 0131 I4: builds the one driver of a platform over its backend modules. Loading: the listed virtual backends start in the operator's order under the supervisor; a backend with only a physical part always starts and is in no list; a backend a record names is loaded drained when it is not listed; the default backend is loaded at every moment (running, else drained). `rejections` are the first pass's, which the daemon emits once it serves; later ones go to `onRejected`.
 */
export async function createPlatformDriver<Services>(
  options: PlatformDriverOptions<Services>,
): Promise<{ readonly driver: Driver; readonly rejections: readonly BackendRejection[] }> {
  const modules = options.modules.filter(
    (module) => module.definition.platform === options.platform,
  );
  const byId = new Map(modules.map((module) => [module.definition.id, module]));
  const opened = new Map(
    modules.map((module) => [module.definition.id, module.open(options.services)]),
  );
  const listed = options.listed.map((id) => {
    const module = byId.get(id);
    if (module === undefined) {
      throw new Error(`No ${options.platform} backend is registered as "${id}"`);
    }
    if (module.definition.virtual === undefined) {
      throw new Error(
        `The ${options.platform} backend "${id}" makes no virtual device, so it is never listed`,
      );
    }
    return id;
  });
  const defaultId = defaultModuleOf(options.platform, modules)?.definition.id;
  const starterOf = (id: string, drained: boolean): BackendStarter => {
    const backend = opened.get(id)!;
    return {
      ...(drained ? { drained: true } : {}),
      id,
      start: async () => (drained ? (backend.startDrained ?? backend.start)() : backend.start()),
    };
  };
  const drainedIds = modules
    .map((module) => module.definition)
    .filter(
      (definition) =>
        definition.virtual !== undefined &&
        (definition.id === defaultId || options.recorded.includes(definition.id)) &&
        (definition.id === defaultId || !listed.includes(definition.id)),
    )
    .map((definition) => definition.id);
  const alwaysOn = modules
    .map((module) => module.definition)
    .filter((definition) => definition.virtual === undefined)
    .map((definition) => definition.id);
  let driver: PlatformDriver<Services> | undefined;
  const supervisor = new BackendSupervisor({
    clock: options.clock,
    platform: options.platform,
    ...(options.onDrainedStarted === undefined
      ? {}
      : { onDrainedStarted: options.onDrainedStarted }),
    ...(options.onRejected === undefined ? {} : { onRejected: options.onRejected }),
    onStarted: (backend) => {
      driver?.offerSeeds();
      options.onStarted?.(backend);
    },
    starters: [
      ...listed.map((id) => starterOf(id, false)),
      ...alwaysOn.map((id) => starterOf(id, false)),
      ...drainedIds.map((id) => starterOf(id, true)),
    ],
  });
  const rejections = await supervisor.start();
  driver = new PlatformDriver(options, modules, supervisor);
  return { driver, rejections };
}
