import {
  AVD_BACKEND,
  BackendNotRunningError,
  BackendRejectedError,
  type ComponentReceipt,
  type DeviceSpec,
  type Driver,
  DriverCrashError,
  type DriverDevice,
  type DriverEstimate,
  type DriverReality,
  DriverTimeoutError,
  type ExactDeviceRequest,
  type PassthroughContext,
  PassthroughRefusedError,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import type {
  AndroidBackend,
  BackendComponents,
  AndroidBackendEntry,
  AndroidPlatformDriverOptions,
} from "./backend.js";
import { ProcessSpawnError } from "../../ports/process/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessEntry } from "../../ports/supervision/index.js";
import { stableError } from "../../shared/stable-error/index.js";
import type { BackendSupervisor } from "./backend-supervisor.js";
import { isRedroidComponent, redroidLevelOf, unknownRedroidComponent } from "./redroid/index.js";
import { mergeBackendCatalogs, PHONES_ONLY_CATALOG } from "./catalog-merge.js";
import {
  routedDeviceTcp,
  routedInput,
  routedScreenCapture,
  type ChannelOwner,
} from "./platform-channels.js";

type AnyDevice = VirtualDriverDevice | PhysicalDriverDevice;

/** why: a channel is offered when any part has it, and each call is then routed by the device's owner. */
function routedChannels(
  owners: readonly ChannelOwner[],
  route: (device: AnyDevice) => ChannelOwner,
  channelsOf: Parameters<typeof routedDeviceTcp>[2],
): Pick<Driver, "screenCapture" | "input" | "deviceTcp"> {
  const readiness = owners.find((owner) => owner.screenCapture !== undefined)?.screenCapture;
  return {
    screenCapture: readiness === undefined ? undefined : routedScreenCapture(route, readiness),
    input: owners.some((owner) => owner.input !== undefined) ? routedInput(route) : undefined,
    deviceTcp: owners.some((owner) => owner.deviceTcp !== undefined)
      ? routedDeviceTcp(route, owners, channelsOf)
      : undefined,
  };
}

type SeedVerbs = Pick<
  Driver,
  "ensureSeed" | "settleSeed" | "settlesSeedsEarly" | "needsSeedMake" | "defaultSeedImageTag"
>;

/** why: the seed verbs of the emulator backend, bound to it, each only when it has one. */
function seedVerbsOf(emulator: AndroidBackend | undefined): SeedVerbs {
  if (emulator === undefined) return {};
  const { defaultSeedImageTag, ensureSeed, needsSeedMake, settleSeed, settlesSeedsEarly } =
    emulator;
  return {
    ...(ensureSeed === undefined ? {} : { ensureSeed: ensureSeed.bind(emulator) }),
    ...(settleSeed === undefined ? {} : { settleSeed: settleSeed.bind(emulator) }),
    ...(settlesSeedsEarly === undefined ? {} : { settlesSeedsEarly }),
    ...(defaultSeedImageTag === undefined
      ? {}
      : {
          // why: a Redroid container has no seed, so only the emulator's own specs have a seed tag.
          defaultSeedImageTag: async (spec: VirtualSpec) =>
            spec.backend === undefined || spec.backend === AVD_BACKEND
              ? defaultSeedImageTag.call(emulator, spec)
              : undefined,
        }),
    ...(needsSeedMake === undefined
      ? {}
      : {
          // why: a Redroid container is made fresh and has no seed, so only the emulator's own specs are asked about.
          needsSeedMake: async (spec: VirtualSpec) =>
            spec.backend === undefined || spec.backend === AVD_BACKEND
              ? needsSeedMake.call(emulator, spec)
              : false,
        }),
  };
}

/**
 * why: the Android platform driver (ADR 0102 §1) names every verb of `Driver` and says for each one where it goes: the device's own backend, the `avd` backend (seeds, their settles and their sources), or the phone part. A verb is never reached by a lookup of its name, so a virtual verb nobody routed is a compile error here, not a silent call to the emulator.
 */
class AndroidPlatformDriver implements Driver {
  readonly #phones: Driver;
  readonly #fixed: AndroidPlatformDriverOptions["backends"];
  readonly #supervisor: BackendSupervisor | undefined;
  readonly #logger: Logger | undefined;
  readonly #fixedNotRunning: readonly string[];
  readonly #drainedNotRunning: readonly string[];
  readonly platform: Driver["platform"];
  readonly defaultModels: Driver["defaultModels"];
  readonly deviceRoot: string;
  readonly confirmReadyBeforeGrant?: boolean;
  readonly nameForLease: Driver["nameForLease"];
  readonly slimTurnsOff: Driver["slimTurnsOff"];
  readonly passthroughTools: Driver["passthroughTools"];
  readonly appFiles: Driver["appFiles"];
  readonly screenCapture: Driver["screenCapture"];
  readonly input: Driver["input"];
  readonly deviceTcp: Driver["deviceTcp"];
  readonly ensureSeed?: NonNullable<Driver["ensureSeed"]>;
  readonly settleSeed?: NonNullable<Driver["settleSeed"]>;
  readonly settlesSeedsEarly?: NonNullable<Driver["settlesSeedsEarly"]>;
  readonly needsSeedMake?: NonNullable<Driver["needsSeedMake"]>;
  readonly defaultSeedImageTag?: NonNullable<Driver["defaultSeedImageTag"]>;

  constructor(options: AndroidPlatformDriverOptions) {
    const { phones } = options;
    this.#phones = phones;
    this.#fixed = options.backends;
    this.#supervisor = options.supervisor;
    this.#logger = options.logger;
    this.#fixedNotRunning = options.notRunning ?? [];
    this.#drainedNotRunning = options.drainedNotRunning ?? [];
    this.platform = phones.platform;
    this.defaultModels = phones.defaultModels;
    this.deviceRoot = phones.deviceRoot;
    if (phones.confirmReadyBeforeGrant !== undefined) {
      this.confirmReadyBeforeGrant = phones.confirmReadyBeforeGrant;
    }
    this.nameForLease = phones.nameForLease;
    this.slimTurnsOff = phones.slimTurnsOff;
    this.passthroughTools = phones.passthroughTools;
    this.appFiles = phones.appFiles;
    const emulator = this.#runningBackend(AVD_BACKEND);
    // why: ADR 0102 §3: seeds, their settles and their sources are the emulator's whatever the order; without that backend a platform has none.
    Object.assign(this, seedVerbsOf(emulator));
    const channels = routedChannels(
      [phones, ...[...this.#entries(), ...this.#drainedEntries()].map((entry) => entry.backend)],
      (device) => this.#ownerOf(device),
      (device) => this.#channelsOf(device),
    );
    this.screenCapture = channels.screenCapture;
    this.input = channels.input;
    this.deviceTcp = channels.deviceTcp;
  }

  /** why: the backends that run now, in the operator's order: the fixed ones, then the supervised ones, which an engine's coming and going changes. */
  #entries(): readonly AndroidBackendEntry[] {
    return [...this.#fixed, ...(this.#supervisor?.entries() ?? [])];
  }

  /** why: ADR 0102 §4: the drained backends that are loaded now, which an engine's coming and going changes. */
  #drainedEntries(): readonly AndroidBackendEntry[] {
    return this.#supervisor?.drainedEntries() ?? [];
  }

  #drainedBackend(id: string): AndroidBackend | undefined {
    return this.#drainedEntries().find((entry) => entry.id === id)?.backend;
  }

  #drainedNotRunningIds(): readonly string[] {
    return [...this.#drainedNotRunning, ...(this.#supervisor?.drainedNotRunning() ?? [])];
  }

  #runningBackend(id: string): AndroidBackend | undefined {
    return this.#entries().find((entry) => entry.id === id)?.backend;
  }

  #notRunning(): readonly string[] {
    return [...this.#fixedNotRunning, ...(this.#supervisor?.notRunning() ?? [])];
  }

  #backendOf(id: string | undefined): AndroidBackend {
    const backend = this.#runningBackend(id ?? AVD_BACKEND);
    if (backend === undefined) throw new BackendNotRunningError("android", id ?? AVD_BACKEND);
    return backend;
  }

  /** why: a phone is the phone part's; a virtual device is its backend's, a drained one's too, and a backend not running is `BackendNotRunningError`. */
  #ownerOf(device: AnyDevice): AndroidBackend | Driver {
    return device.physical ? this.#phones : this.#servingBackendOf(device.backend);
  }

  /** why: the same as `#ownerOf` for a read that must not throw: a device of a backend not running has no channels. */
  #channelsOf(device: AnyDevice): ChannelOwner | undefined {
    if (device.physical) return this.#phones;
    const id = device.backend ?? AVD_BACKEND;
    return this.#runningBackend(id) ?? this.#drainedBackend(id);
  }

  /** why: the ids of the backends that run, in the operator's order. */
  backends(): readonly string[] {
    return this.#entries().map((entry) => entry.id);
  }

  /** why: ADR 0102 §4: the ids loaded for cleanup only, whether or not their engine answered. */
  drainedBackends(): readonly string[] {
    return [...this.#drainedEntries().map((entry) => entry.id), ...this.#drainedNotRunningIds()];
  }

  /** why: a drained backend serves the verbs of the devices it made (their lease's end included) beside the running ones, and makes none. */
  #servingBackendOf(id: string | undefined): AndroidBackend {
    return this.#drainedBackend(id ?? AVD_BACKEND) ?? this.#backendOf(id);
  }

  /** why: ADR 0102 §3: seeds and baseline sources are the `avd` backend's, running or drained; when it cannot load, the sources are unreadable, never gone. */
  #sourcesBackend(): AndroidBackend | undefined {
    const emulator = this.#runningBackend(AVD_BACKEND) ?? this.#drainedBackend(AVD_BACKEND);
    if (emulator !== undefined) return emulator;
    if ([...this.#notRunning(), ...this.#drainedNotRunningIds()].includes(AVD_BACKEND)) {
      throw new BackendNotRunningError("android", AVD_BACKEND);
    }
    return undefined;
  }

  /** why: ADR 0102 §1: whether a lease request may name an image tag on this running backend. */
  backendTakesImageTags(backend: string): boolean {
    return this.#entries().find((entry) => entry.id === backend)?.imageTags === true;
  }

  async revalidateRoot(): Promise<void> {
    return this.#phones.revalidateRoot();
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    return this.#backendOf(request.backend).resolveSpec(request);
  }

  /** why: I12: a `redroid-<API level>` id is the Redroid backend's, and refused as unknown, with the same ids, while that backend does not run; every other id is an SDK system image, the phone part's. */
  #componentsOf(component: string): BackendComponents | Driver {
    if (!isRedroidComponent(component)) return this.#phones;
    const components = this.#runningBackend("redroid")?.components;
    if (components === undefined) throw unknownRedroidComponent(component);
    return components;
  }

  async findComponent(component: string) {
    return this.#componentsOf(component).findComponent(component);
  }

  componentServes(component: string) {
    return isRedroidComponent(component)
      ? { backend: "redroid", osVersion: redroidLevelOf(component) }
      : { osVersion: component };
  }

  async installComponent(...args: Parameters<Driver["installComponent"]>) {
    return this.#componentsOf(args[0]).installComponent(...args);
  }

  /** why: I12: an image lives on the engine's disk, so a Redroid component reserves none. */
  async componentFootprint(...args: Parameters<Driver["componentFootprint"]>) {
    return isRedroidComponent(args[0]) ? undefined : this.#phones.componentFootprint(...args);
  }

  /** why: SDK images only: Redroid's list and sizes belong to the container engine's own images (ADR 0102). */
  async availableComponents(...args: Parameters<Driver["availableComponents"]>) {
    return this.#phones.availableComponents(...args);
  }

  async listComponents(options: Parameters<Driver["listComponents"]>[0] = {}) {
    const { component, partial } = options;
    return component === undefined
      ? this.#listAll(partial === true)
      : this.#listOwnersOf(component);
  }

  /** why: unreadable is not gone: a removal reads only the backend that owns the component's id. While Redroid is configured but its engine is down or unreadable, a `redroid-<level>` removal rejects with `BackendNotRunningError` at every call; while this worker does not run Redroid (not listed, or drained) it is the unknown-component refusal of `installComponent`, never an empty listing, which would read as "not installed". An SDK image stays removable meanwhile. */
  async #listOwnersOf(component: string) {
    if (!isRedroidComponent(component)) return this.#phones.listComponents();
    const redroid = this.#runningBackend("redroid")?.components;
    if (redroid !== undefined) {
      return this.#whileRedroidAnswers(async () => redroid.listComponents());
    }
    if (this.#redroidConfigured()) throw new BackendNotRunningError("android", "redroid");
    throw unknownRedroidComponent(component);
  }

  /** why: a display listing (`partial`) keeps the SDK images and leaves out only the engine's, and says why; a listing that is not `partial` rejects while the engine cannot be read. */
  async #listAll(partial: boolean) {
    const phones = await this.#phones.listComponents();
    const redroid = this.#runningBackend("redroid")?.components;
    if (redroid === undefined) {
      if (this.#redroidConfigured() && !partial) {
        throw new BackendNotRunningError("android", "redroid");
      }
      return phones;
    }
    try {
      return [...phones, ...(await this.#readRedroid(redroid))];
    } catch (error: unknown) {
      if (!partial) throw error;
      if (!(error instanceof BackendRejectedError)) {
        this.#logger?.warn("A driver could not list its installed components", {
          error: stableError(error),
          platform: this.platform,
        });
      }
      return phones;
    }
  }

  #redroidConfigured(): boolean {
    return this.#notRunning().includes("redroid");
  }

  /** why: an engine that does not answer is out of service from this call on, not at the next check. */
  async #readRedroid(redroid: BackendComponents) {
    try {
      return await redroid.listComponents();
    } catch (error: unknown) {
      if (error instanceof BackendRejectedError) this.#supervisor?.markDown("redroid", error);
      throw error;
    }
  }

  /** why: a receipt names its owner: an image's id is a Redroid component's, and an SDK system image's receipt never holds one. */
  async removeComponent(receipt: ComponentReceipt, options: { readonly signal: AbortSignal }) {
    if (!Object.hasOwn(receipt, "imageId")) return this.#phones.removeComponent(receipt, options);
    const redroid = this.#runningBackend("redroid")?.components;
    if (redroid === undefined) throw new BackendNotRunningError("android", "redroid");
    return this.#whileRedroidAnswers(async () => redroid.removeComponent(receipt, options));
  }

  /** why: both calls a Redroid removal makes (the listing that finds the image, and its own listing, `docker image rm` and re-listing) answer `BackendNotRunningError` unless the engine said something about the image itself (`ComponentNotOwnedError`, `ComponentInUseError`, or a `DriverCrashError` marked `answered`) or the failure is a bug of ours. A known engine failure or a time limit also takes the backend out of service; any other Docker failure names Docker's first line and leaves the backend serving leases. */
  async #whileRedroidAnswers<Result>(run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (error: unknown) {
      if (error instanceof BackendRejectedError) {
        this.#supervisor?.markDown("redroid", error);
        throw new BackendNotRunningError("android", "redroid");
      }
      if (error instanceof DriverTimeoutError) {
        this.#supervisor?.markDown(
          "redroid",
          new BackendRejectedError("engine-unreachable", error.message),
        );
        throw new BackendNotRunningError("android", "redroid");
      }
      if (error instanceof DriverCrashError && error.answered) throw error;
      if (error instanceof DriverCrashError || error instanceof ProcessSpawnError) {
        throw new BackendNotRunningError("android", "redroid", error.message.split("\n")[0]);
      }
      throw error;
    }
  }

  async provision(spec: VirtualSpec, options?: Parameters<Driver["provision"]>[1]) {
    return this.#backendOf(spec.backend).provision(spec, options);
  }

  async listSources() {
    return this.#sourcesBackend()?.listSources() ?? [];
  }

  async destroySource(sourceId: string) {
    const emulator = this.#sourcesBackend();
    if (emulator === undefined) throw new BackendNotRunningError("android", AVD_BACKEND);
    return emulator.destroySource(sourceId);
  }

  async saveSource(device: VirtualDriverDevice) {
    return this.#servingBackendOf(device.backend).saveSource(device);
  }

  saveRefusal(device: VirtualDriverDevice): string | undefined {
    const id = device.backend ?? AVD_BACKEND;
    // why: I10: a backend not running still refuses its devices' save, so `baseline save` never ends the lease of a device it will then fail to save.
    return (
      (this.#runningBackend(id) ?? this.#drainedBackend(id))?.saveRefusal?.(device) ??
      this.#supervisor?.saveRefusalOf(id)
    );
  }

  async makeReady(device: VirtualDriverDevice, options: Parameters<Driver["makeReady"]>[1]) {
    return this.#whileItsEngineAnswers(device, async (backend) =>
      backend.makeReady(device, options),
    );
  }

  async reclaim(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    return this.#phones.reclaim(device, options);
  }

  reclaimStrategy(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    return this.#phones.reclaimStrategy(device, options);
  }

  async shutdown(device: VirtualDriverDevice) {
    return this.#whileItsEngineAnswers(device, async (backend) => backend.shutdown(device));
  }

  async destroy(device: VirtualDriverDevice) {
    return this.#whileItsEngineAnswers(device, async (backend) => backend.destroy(device));
  }

  /** why: B36: an engine that stops between two checks fails the verb with `BackendRejectedError`; the backend is out of service from then on and the verb is `BackendNotRunningError`, which leaves a lease's end `reclaiming` for `resumeBackend` instead of quarantining the device. */
  async #whileItsEngineAnswers<Result>(
    device: VirtualDriverDevice,
    run: (backend: AndroidBackend) => Promise<Result>,
  ): Promise<Result> {
    const id = device.backend ?? AVD_BACKEND;
    try {
      return await run(this.#servingBackendOf(id));
    } catch (error: unknown) {
      if (!(error instanceof BackendRejectedError)) throw error;
      this.#supervisor?.markDown(id, error);
      throw new BackendNotRunningError("android", id);
    }
  }

  async listManaged(): Promise<DriverReality> {
    // why: ADR 0102 §7: unreadable is not gone. The backends that run and the ids that do not are read together before the first await, so a backend that starts or stops during the listing is read as it was when the listing began.
    const loaded = [...this.#entries(), ...this.#drainedEntries()];
    const notRunning = [...this.#notRunning(), ...this.#drainedNotRunningIds()];
    const settled = await Promise.allSettled(loaded.map((entry) => entry.backend.listManaged()));
    // why: a backend whose engine does not answer is not running from this call on, not at the next 30 s check.
    for (const [index, result] of settled.entries()) {
      if (result.status === "rejected" && result.reason instanceof BackendRejectedError) {
        this.#supervisor?.markDown(loaded[index]!.id, result.reason);
      }
    }
    // why: a listed device names the backend that listed it, so a verb on it (an orphan's purge) goes to that backend and not to `avd`.
    const readings = settled.flatMap((result, index) =>
      result.status === "fulfilled" ? [named(result.value, loaded[index]!.id)] : [],
    );
    const failed = loaded.flatMap((entry, index) =>
      settled[index]!.status === "rejected" ? [entry.id] : [],
    );
    return {
      devices: readings.flatMap((reading) => reading.devices),
      processes: readings.flatMap((reading) => reading.processes),
      unreadableBackends: [...new Set([...failed, ...notRunning])],
    };
  }

  async inspectPhysical(id: string) {
    return this.#phones.inspectPhysical(id);
  }

  async listPresentPhysical(enrolled: Parameters<Driver["listPresentPhysical"]>[0]) {
    return this.#phones.listPresentPhysical(enrolled);
  }

  async listAttachedPhysical() {
    return this.#phones.listAttachedPhysical();
  }

  async listCatalog(options?: Parameters<Driver["listCatalog"]>[0]) {
    if (options?.backend !== undefined)
      return this.#backendOf(options.backend).listCatalog(options);
    const entries = this.#entries();
    if (entries.length === 0) return PHONES_ONLY_CATALOG;
    const settled = await Promise.allSettled(
      entries.map((entry) => entry.backend.listCatalog(options)),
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
    // why: an estimate is only a number, and status and doctor ask it of a device whose backend is not running: the phone part answers it then, instead of failing the read.
    const id = this.#deviceOf(estimate)?.backend ?? spec.backend ?? AVD_BACKEND;
    const owner = spec.physical
      ? this.#phones
      : (this.#runningBackend(id) ?? this.#drainedBackend(id) ?? this.#phones);
    if (estimate.operation === "boot" && estimate.device !== undefined) {
      return owner.estimate({ ...estimate, device: estimate.device, operation: "boot" }, spec);
    }
    return owner.estimate(estimate, spec);
  }

  #deviceOf(estimate: DriverEstimate): DriverDevice | undefined {
    return estimate.operation === "boot" ? estimate.device : undefined;
  }

  /** why: a read that must not throw: a device of a backend not running, or of one without `cpuRoot`, has no root. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    const id = device.backend ?? AVD_BACKEND;
    return (this.#runningBackend(id) ?? this.#drainedBackend(id))?.cpuRoot?.(device, processes);
  }

  leaseEnvironment(device: AnyDevice) {
    return this.#ownerOf(device).leaseEnvironment(device);
  }

  virtualLeaseEnvironment() {
    return this.#phones.virtualLeaseEnvironment();
  }

  agentDeviceEnvironment() {
    return this.#phones.agentDeviceEnvironment?.() ?? {};
  }

  async dispose() {
    this.#supervisor?.stop();
    return this.#phones.dispose?.();
  }

  async passthrough(
    tool: string,
    device: AnyDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ) {
    const owner = device === undefined ? this.#phones : this.#ownerOf(device);
    if (owner.passthrough === undefined) {
      throw new PassthroughRefusedError(
        tool,
        "this device's backend builds no passthrough command",
      );
    }
    return owner.passthrough(tool, device, args, context);
  }

  async findLegacy(driverDeviceId: string) {
    return this.#phones.findLegacy?.(driverDeviceId);
  }

  async destroyLegacy(device: VirtualDriverDevice) {
    return this.#phones.destroyLegacy?.(device);
  }

  async advisories() {
    return this.#phones.advisories?.() ?? [];
  }

  async toolVersions() {
    return this.#phones.toolVersions?.() ?? [];
  }
}

function named(reading: DriverReality, backend: string): DriverReality {
  const own = <Device extends DriverDevice>(device: Device): Device =>
    device.backend === undefined ? { ...device, backend } : device;
  return {
    ...reading,
    devices: reading.devices.map(own),
    processes: reading.processes.map(own),
  };
}

export function createAndroidPlatformDriver(options: AndroidPlatformDriverOptions): Driver {
  return new AndroidPlatformDriver(options);
}
