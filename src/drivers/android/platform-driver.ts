import {
  AVD_BACKEND,
  BackendNotRunningError,
  type ComponentReceipt,
  type DeviceSpec,
  type Driver,
  type DriverDevice,
  type DriverEstimate,
  type DriverReality,
  type ExactDeviceRequest,
  type PassthroughContext,
  PassthroughRefusedError,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import type { AndroidBackend, AndroidPlatformDriverOptions } from "./backend.js";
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

/**
 * why: the Android platform driver (ADR 0102 §1) names every verb of `Driver` and says for each one where it goes: the device's own backend, the `avd` backend (seeds, their settles and their sources), or the phone part. A verb is never reached by a lookup of its name, so a virtual verb nobody routed is a compile error here, not a silent call to the emulator.
 */
class AndroidPlatformDriver implements Driver {
  readonly #phones: Driver;
  readonly #entries: AndroidPlatformDriverOptions["backends"];
  readonly #notRunning: readonly string[];
  readonly #drained: AndroidPlatformDriverOptions["backends"];
  readonly #drainedNotRunning: readonly string[];
  readonly #drainedById: ReadonlyMap<string, AndroidBackend>;
  readonly #running: ReadonlyMap<string, AndroidBackend>;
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

  constructor(options: AndroidPlatformDriverOptions) {
    const { phones } = options;
    this.#phones = phones;
    this.#entries = options.backends;
    this.#notRunning = options.notRunning ?? [];
    this.#drained = options.drained ?? [];
    this.#drainedNotRunning = options.drainedNotRunning ?? [];
    this.#drainedById = new Map(this.#drained.map((entry) => [entry.id, entry.backend]));
    this.#running = new Map(options.backends.map((entry) => [entry.id, entry.backend]));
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
    const emulator = this.#running.get(AVD_BACKEND);
    // why: ADR 0102 §3: seeds, their settles and their sources are the emulator's whatever the order; without that backend a platform has none.
    if (emulator?.ensureSeed !== undefined) this.ensureSeed = emulator.ensureSeed.bind(emulator);
    if (emulator?.settleSeed !== undefined) this.settleSeed = emulator.settleSeed.bind(emulator);
    const channels = routedChannels(
      [phones, ...options.backends.map((e) => e.backend)],
      (device) => this.#ownerOf(device),
      (device) => this.#channelsOf(device),
    );
    this.screenCapture = channels.screenCapture;
    this.input = channels.input;
    this.deviceTcp = channels.deviceTcp;
  }

  #backendOf(id: string | undefined): AndroidBackend {
    const backend = this.#running.get(id ?? AVD_BACKEND);
    if (backend === undefined) throw new BackendNotRunningError("android", id ?? AVD_BACKEND);
    return backend;
  }

  /** why: a phone is the phone part's; a virtual device is its backend's, and a backend not running is `BackendNotRunningError`. */
  #ownerOf(device: AnyDevice): AndroidBackend | Driver {
    return device.physical ? this.#phones : this.#backendOf(device.backend);
  }

  /** why: the same as `#ownerOf` for a read that must not throw: a device of a backend not running has no channels. */
  #channelsOf(device: AnyDevice): ChannelOwner | undefined {
    return device.physical ? this.#phones : this.#running.get(device.backend ?? AVD_BACKEND);
  }

  /** why: the ids of the backends that run, in the operator's order. */
  backends(): readonly string[] {
    return this.#entries.map((entry) => entry.id);
  }

  /** why: ADR 0102 §5: the ids loaded for cleanup only, whether or not their engine answered. */
  drainedBackends(): readonly string[] {
    return [...this.#drained.map((entry) => entry.id), ...this.#drainedNotRunning];
  }

  /** why: a drained backend serves the cleanup verbs of the devices it made, beside the running ones. */
  #cleanupBackendOf(id: string | undefined): AndroidBackend {
    return this.#drainedById.get(id ?? AVD_BACKEND) ?? this.#backendOf(id);
  }

  async revalidateRoot(): Promise<void> {
    return this.#phones.revalidateRoot();
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    return this.#backendOf(request.backend).resolveSpec(request);
  }

  async findComponent(component: string) {
    return this.#phones.findComponent(component);
  }

  async installComponent(...args: Parameters<Driver["installComponent"]>) {
    return this.#phones.installComponent(...args);
  }

  componentFootprint(component: string) {
    return this.#phones.componentFootprint(component);
  }

  async listComponents() {
    return this.#phones.listComponents();
  }

  async removeComponent(receipt: ComponentReceipt, options: { readonly signal: AbortSignal }) {
    return this.#phones.removeComponent(receipt, options);
  }

  async provision(spec: VirtualSpec, options?: Parameters<Driver["provision"]>[1]) {
    return this.#backendOf(spec.backend).provision(spec, options);
  }

  async listSources() {
    const emulator = this.#running.get(AVD_BACKEND);
    return emulator === undefined ? [] : emulator.listSources();
  }

  async destroySource(sourceId: string) {
    return this.#backendOf(AVD_BACKEND).destroySource(sourceId);
  }

  async saveSource(device: VirtualDriverDevice) {
    return this.#backendOf(device.backend).saveSource(device);
  }

  async makeReady(device: VirtualDriverDevice, options: Parameters<Driver["makeReady"]>[1]) {
    return this.#backendOf(device.backend).makeReady(device, options);
  }

  async reclaim(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    return this.#phones.reclaim(device, options);
  }

  reclaimStrategy(device: AnyDevice, options: { readonly clean: "standard" | "full" }) {
    return this.#phones.reclaimStrategy(device, options);
  }

  async shutdown(device: VirtualDriverDevice) {
    return this.#cleanupBackendOf(device.backend).shutdown(device);
  }

  async destroy(device: VirtualDriverDevice) {
    return this.#cleanupBackendOf(device.backend).destroy(device);
  }

  async listManaged(): Promise<DriverReality> {
    const loaded = [...this.#entries, ...this.#drained];
    const settled = await Promise.allSettled(loaded.map((entry) => entry.backend.listManaged()));
    const readings = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const failed = loaded.flatMap((entry, index) =>
      settled[index]!.status === "rejected" ? [entry.id] : [],
    );
    return {
      devices: readings.flatMap((reading) => reading.devices),
      processes: readings.flatMap((reading) => reading.processes),
      unreadableBackends: [...failed, ...this.#notRunning, ...this.#drainedNotRunning],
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
    if (this.#entries.length === 0) return PHONES_ONLY_CATALOG;
    const settled = await Promise.allSettled(
      this.#entries.map((entry) => entry.backend.listCatalog(options)),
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
    const owner = spec.physical
      ? this.#phones
      : this.#backendOf(this.#deviceOf(estimate)?.backend ?? spec.backend);
    if (estimate.operation === "boot" && estimate.device !== undefined) {
      return owner.estimate({ ...estimate, device: estimate.device, operation: "boot" }, spec);
    }
    return owner.estimate(estimate, spec);
  }

  #deviceOf(estimate: DriverEstimate): DriverDevice | undefined {
    return estimate.operation === "boot" ? estimate.device : undefined;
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

export function createAndroidPlatformDriver(options: AndroidPlatformDriverOptions): Driver {
  return new AndroidPlatformDriver(options);
}
