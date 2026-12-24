import { join } from "node:path";

import {
  type LegacyDevice,
  type DriverAdvisory,
  type ComponentFootprint,
  type ComponentInstallProgress,
  type ComponentInstallResult,
  type ComponentOffer,
  type ComponentReceipt,
  type ComponentRemoval,
  type ExactDeviceRequest,
  type Driver,
  type DriverCatalogEntry,
  type DriverComponent,
  type DriverDevice,
  type DriverSource,
  type DriverEstimate,
  type DriverReality,
  type VirtualDriverDevice,
  type InstalledComponent,
  removeListedComponent,
  type DeviceSpec,
  type VirtualSpec,
} from "../../../../driver-api/index.js";
import type { ProcessEntry, ProcessTable } from "../../../../ports/supervision/index.js";
import { withStop } from "../../../../shared/error-message/index.js";
import type { DeviceProfileSourceDiagnostic } from "../../device-profile-source.js";
import { emulatorScreenTarget } from "../../screen-target.js";
import type { AndroidServices } from "../../services.js";
import { AVDMANAGER_TIMEOUT_MS, AdbTools } from "./adb-tools.js";
import { AvdConfig } from "./avd-config.js";
import { Catalog } from "./catalog.js";
import { ConsolePorts, portAllocatorFor } from "./console-ports.js";
import { isAndroidDriverData } from "./data.js";
import { emulatorLaunchOf } from "./definition.js";
import { DeviceTable } from "./device-table.js";
import { emulatorRootOnPort } from "./emulator-pids.js";
import {
  COLD_BOOT_ESTIMATE_MS,
  Emulator,
  WIFI_PER_EMULATOR_FLAGS,
  type SnapshotColdBootDiagnostic,
} from "./emulator.js";
import { HostGpu, type HostGpuCheckedDiagnostic } from "./host-gpu.js";
import { offeredImages } from "./offered-images.js";
import { Ownership } from "./ownership.js";
import { PublishedImages } from "./published-images.js";
import { BOOT_SNAPSHOT, PROVISION_ESTIMATE_MS, SEED_MAKE_ESTIMATE_MS, Seeds } from "./seeds.js";
import { AndroidHostGpuTable } from "./source-data.js";
import { SystemImages, systemImagePackage } from "./system-images.js";

// why: how long a lease waits for a ready emulator to answer adb before its grant (#2112); an emulator that dropped off adb is announced again and answers in seconds, so the boot timeout would only stall the request.
const CONFIRM_TIMEOUT_MS = 20_000;
// why: the reclaim estimates below price the two strategies `virtualReclaimStrategy` still names; this backend
// reclaims no virtual device (a released one is deleted), so they were measured on an M3 Pro against Pixel 8 / API 35
// when it did: 2.4-5.1s for the snapshot strategy.
const SNAPSHOT_RECLAIM_ESTIMATE_MS = 6_000;
// why: measured on the same hardware at 22.8-42.8s (median 31.7s) for the wipe strategy; the slow
// branch is the one quoted, so `Doctor` never reads a slow reclaim as stalled.
const WIPE_RECLAIM_ESTIMATE_MS = 32_000;

/** why: what the emulator backend reports outside a verb, for the daemon to log. */
export type AvdDiagnostic =
  | SnapshotColdBootDiagnostic
  | DeviceProfileSourceDiagnostic
  | HostGpuCheckedDiagnostic;

/** why: ADR 0131 §2: the emulator backend's parts (ADR 0063) and the verbs the module hands to the platform driver: the emulators in the owned AVD home and the seeds they copy. */
export class AvdBackend {
  readonly #services: AndroidServices;
  readonly #adbTools: AdbTools;
  readonly #avdConfigPart: AvdConfig;
  readonly #catalog: Catalog;
  readonly #consolePorts: ConsolePorts;
  readonly #deviceTable: DeviceTable;
  readonly #emulator: Emulator;
  readonly #hostGpu: HostGpu;
  readonly #ownership: Ownership;
  readonly #seeds: Seeds;
  readonly #publishedImages: PublishedImages;
  readonly #systemImages: SystemImages;
  readonly settleSeed?: NonNullable<Driver["settleSeed"]>;
  #reattached: Promise<void> | undefined;

  constructor(services: AndroidServices) {
    this.#services = services;
    const { adbServer, bootTimeoutMs, clock, filesystem, idGenerator, processRunner, sdk } =
      services;
    const deviceRoot = services.ownedRoot;
    const launch = emulatorLaunchOf(services.config);
    const adbTools = new AdbTools({
      adb: adbServer.adb,
      clock,
      deviceRoot,
      emulator: sdk.emulator,
      env: () => adbServer.env(),
      processRunner,
    });
    this.#adbTools = adbTools;
    this.#hostGpu = new HostGpu({
      clock,
      configured: { headless: launch.headless, gpu: launch.gpu },
      emulatorVersion: () => this.#emulator.version(),
      onChecked: services.onDiagnostic,
      table: new AndroidHostGpuTable(services.database),
    });
    this.#avdConfigPart = new AvdConfig({
      adb: adbServer.adb,
      adbTools,
      filesystem,
      idGenerator,
      graphics: { headless: launch.headless, gpu: launch.gpu },
      cores: launch.cores,
      seedOnlyInputs: seedOnlyInputs(),
    });
    this.#ownership = new Ownership({ adb: adbServer.adb, adbTools, filesystem });
    this.#emulator = new Emulator({
      adb: adbServer.adb,
      adbServerPort: adbServer.port,
      adbTools,
      clock,
      deviceRoot,
      emulator: sdk.emulator,
      emulatorLaunch: launch,
      dnsServers: services.dnsServers,
      filesystem,
      hostGpu: this.#hostGpu,
      onDiagnostic: services.onDiagnostic,
      ownership: this.#ownership,
      processRunner,
      processTable: services.processTable,
      bootTimeoutMs,
      tcpProbe: services.tcpProbe,
    });
    // why: Where an AVD Simlock made before it owned a root still sits: the AVD home the user
    // had configured then, or the SDK's own default. Used only by `findLegacy` /
    // `destroyLegacy` -- the fallback CP3 deleted from the driver proper, kept exactly here
    // because a stranded device cannot be found anywhere else (ADR 0001, Migration) -- and
    // read by `SystemImages.listComponents`, which counts the user's own AVDs there (ADR 0010 §8).
    const legacyAvdHome =
      services.baseEnv.ANDROID_AVD_HOME ?? join(services.homeDirectory, ".android", "avd");
    this.#publishedImages = new PublishedImages({
      clock,
      hostAbi: services.hostAbi,
      logger: services.logger,
      reader: services.publishedLists,
    });
    this.#systemImages = new SystemImages({
      acceptAndroidLicenses: services.acceptAndroidLicenses,
      clock,
      deviceRoot,
      filesystem,
      hostAbi: services.hostAbi,
      legacyAvdHome,
      processRunner,
      sdk,
    });
    this.#deviceTable = new DeviceTable({
      adbTools,
      avdConfig: this.#avdConfigPart,
      avdmanager: sdk.avdmanager,
      baseEnv: services.baseEnv,
      deviceRoot,
      filesystem,
      legacyAvdHome,
      ownership: this.#ownership,
      register: (consolePort) => this.#emulator.register(consolePort),
    });
    this.#consolePorts = new ConsolePorts({
      adbTools,
      allocator: portAllocatorFor(processRunner, adbServer.adb),
      tcpProbe: services.tcpProbe,
    });
    this.#catalog = new Catalog({
      avdmanager: sdk.avdmanager,
      clock,
      avdmanagerEnv: () => adbTools.env(),
      deviceProfileSources: services.deviceProfileSources,
      env: services.baseEnv,
      filesystem,
      homeDirectory: services.homeDirectory,
      onDiagnostic: services.onDiagnostic,
      processRunner,
      sdkRoot: sdk.root,
      systemImages: this.#systemImages,
    });
    this.#seeds = new Seeds({
      adb: adbServer.adb,
      adbTools,
      avdConfig: this.#avdConfigPart,
      avdmanager: sdk.avdmanager,
      catalog: this.#catalog,
      clock,
      bootTimeoutMs,
      consolePorts: this.#consolePorts,
      database: services.database,
      deviceRoot,
      deviceTable: this.#deviceTable,
      emulator: this.#emulator,
      filesystem,
      hostGpu: this.#hostGpu,
      idGenerator,
      logger: services.logger,
      ownership: this.#ownership,
      platform: services.platform,
      processRunner,
      processTable: services.processTable,
      systemImages: this.#systemImages,
    });
    this.#joinChannels();
    // why: a settle judges its copy from the process table; a backend given none offers no `settleSeed`, so core never asks it.
    const { processTable } = services;
    if (processTable !== undefined) this.settleSeed = this.#settleOver(processTable);
  }

  #settleOver(processTable: ProcessTable): NonNullable<Driver["settleSeed"]> {
    return async (sourceId, options) => this.#seeds.settleSeed(processTable, sourceId, options);
  }

  /** why: an emulator is reached by its serial on Simlock's own adb server, with the scoped environment every other emulator call carries. */
  #joinChannels(): void {
    const { adbServer, channels, processRunner } = this.#services;
    channels.join({
      isOwn: async (device) => this.#ownership.deviceIsOwn(device),
      runAdb: async (device, args, timeoutMs, signal) => {
        const { serial } = this.#adbTools.dataFor(device);
        if (serial === "") throw new Error("the emulator is not running");
        return await processRunner.run(
          adbServer.adb,
          ["-P", String(adbServer.port), "-s", serial, ...args],
          { env: adbServer.env(), timeoutMs, ...(signal === undefined ? {} : { signal }) },
        );
      },
      screenTarget: async (device, tcp) =>
        emulatorScreenTarget(
          processRunner,
          adbServer.adb,
          tcp,
          adbServer.port,
          () => adbServer.env(),
          this.#adbTools.dataFor(device).serial,
          device.deviceId,
        ),
      serves: (device) => !device.physical && isAndroidDriverData(device.driverData),
    });
  }

  /** why: X3: an emulator that outlived the daemon is announced again once in a daemon's life, whether the backend starts listed or drained; the default backend starts both ways on one worker. */
  async reattachRunningEmulators(): Promise<void> {
    this.#reattached ??= this.#deviceTable.reattachRunningEmulators();
    await this.#reattached;
  }

  async findLegacy(driverDeviceId: string): Promise<LegacyDevice | undefined> {
    return this.#deviceTable.findLegacy(driverDeviceId);
  }

  async destroyLegacy(device: DriverDevice): Promise<void> {
    await this.#deviceTable.destroyLegacy(device);
  }

  /** why: an emulator's root is the process started for its console port; a phone and data that cannot be read have none. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    return isAndroidDriverData(device.driverData)
      ? emulatorRootOnPort(processes, device.driverData.port)
      : undefined;
  }

  leaseEnvironment(device: Pick<DriverDevice, "address">): Readonly<Record<string, string>> {
    // why: without the port their `adb` talks to the shared server, which cannot see the emulator.
    const server = { ANDROID_ADB_SERVER_PORT: String(this.#services.adbServer.port) };
    // why: ADR 0119 §4: a settle's emulator shares the adb server with the leased one, so a plain `adb` needs the serial; an emulator with no address yet has none to give.
    return device.address === "" ? server : { ...server, ANDROID_SERIAL: device.address };
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    if (request.platform !== "android") {
      throw new Error(`Android driver cannot resolve ${request.platform} requests`);
    }

    return this.#catalog.resolveSpec(request);
  }

  async listSources(): Promise<readonly DriverSource[]> {
    return this.#seeds.listSources();
  }

  async saveSource(
    device: VirtualDriverDevice,
  ): Promise<{ sourceId: string; sizeBytes?: number; imageTag?: string }> {
    return this.#seeds.saveSource(device);
  }

  async destroySource(sourceId: string): Promise<void> {
    return this.#seeds.destroySource(sourceId);
  }

  async ensureSeed(spec: VirtualSpec): ReturnType<NonNullable<Driver["ensureSeed"]>> {
    return this.#seeds.ensureSeed(spec);
  }

  async needsSeedMake(spec: VirtualSpec): Promise<boolean> {
    return this.#seeds.needsSeedMake(spec);
  }

  async defaultSeedImageTag(spec: VirtualSpec): Promise<string | undefined> {
    return this.#seeds.defaultSeedImageTag(spec);
  }

  async provision(
    spec: VirtualSpec,
    options: { readonly source?: string; readonly signal?: AbortSignal } = {},
  ): Promise<DriverDevice> {
    return this.#seeds.provision(spec, options);
  }

  /**
   * why: Returns the device with its address re-read: see `Driver.makeReady` for why it is read here.
   *
   * `options.purpose === "recover"` boots and nothing else: a cold boot from disk, never a
   * snapshot load and never a wipe, since the device is still leased and its data is the
   * agent's.
   */
  async makeReady(
    device: DriverDevice,
    options?: { readonly purpose: "prepare" | "recover" | "confirm" },
  ): Promise<DriverDevice> {
    const data = this.#adbTools.dataFor(device);
    return this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      const confirming = options?.purpose === "confirm";
      // why: a ready emulator the driver holds no process for (after a daemon restart) is only probed and announced again, never started a second time.
      if (state.handle !== undefined || confirming) {
        const running = this.#consolePorts.onReservedPort(data, state);
        await this.#emulator.waitForReadiness(
          running,
          this.#services.clock.now(),
          undefined,
          undefined,
          confirming ? CONFIRM_TIMEOUT_MS : undefined,
        );
        // why: The device was already running (or booting) under this driver instance, so its mark
        // can't have gone stale. Re-mark anyway: this is the
        // single readiness transition that lets a caller re-lease an already-ready device
        // without ever seeing a moment where "ready" and "marked" disagree.
        await this.#avdConfigPart.writeMark(running);
        return { address: running.serial, deviceId: device.deviceId, driverData: running };
      }

      if (options?.purpose === "recover") {
        state.handle = await this.#emulator.start(data, ["-no-snapshot-load"], false);
        await this.#avdConfigPart.writeMark(data);
        return { address: data.serial, deviceId: device.deviceId, driverData: data };
      }

      if (data.avdHome !== undefined) {
        const copy = await this.#consolePorts.withReservedPort(data, state);
        state.handle = await this.#emulator.start(copy, ["-snapshot", BOOT_SNAPSHOT], true);
        await this.#avdConfigPart.writeMark(copy);
        return { address: copy.serial, deviceId: device.deviceId, driverData: copy };
      }

      // why: a device made before copies has no boot snapshot: it boots once with a wipe and is destroyed at its release.
      const booted = await this.#consolePorts.withReservedPort(data, state);
      state.handle = await this.#emulator.start(booted, ["-wipe-data", "-no-snapshot-load"], false);
      await this.#avdConfigPart.writeMark(booted);
      return { address: booted.serial, deviceId: device.deviceId, driverData: booted };
    });
  }

  async shutdown(device: DriverDevice): Promise<void> {
    const data = this.#adbTools.dataFor(device);
    await this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      await this.#emulator.shutdown(data, state.handle);
      state.handle = undefined;
    });
  }

  async destroy(device: DriverDevice): Promise<void> {
    const data = this.#adbTools.dataFor(device);
    await this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      // why: After a restart a stopped device's recorded port may be another device's (#52), so a
      // handle-less device is sent a kill only on a serial whose own answer names its AVD directory.
      if (state.handle !== undefined) {
        await this.#emulator.shutdown(this.#consolePorts.onReservedPort(data, state), state.handle);
        state.handle = undefined;
      } else if (state.restored === true) {
        await this.#emulator.stopUnowned(data);
      }
      if (data.avdHome === undefined) {
        await this.#adbTools.runOrThrow(
          this.#services.sdk.avdmanager,
          ["delete", "avd", "-n", data.avdName],
          { timeoutMs: AVDMANAGER_TIMEOUT_MS },
        );
      } else {
        await this.#services.filesystem.rm(data.avdHome);
      }
      this.#deviceTable.delete(data);
      if (state.port !== undefined) {
        this.#consolePorts.release(state.port);
      }
      await this.#services.channels.deviceTcp?.release({ ...device, physical: false as const });
    });
  }

  async advisories(): Promise<readonly DriverAdvisory[]> {
    const hidden = await this.#catalog.hiddenProfiles();
    return [
      ...(await this.#defaultImageTagAdvisories()),
      ...(await this.#hostGpuAdvisories()),
      ...hidden.map(({ libraryName, userName }) => ({
        code: "device-profile-hidden",
        message: `"${userName}" in devices.xml is not used: Simlock's own ${libraryName} profile answers to that name`,
      })),
    ];
  }

  // why: ADR 0120 §5: a worker whose host GPU check failed draws on the CPU, and says so with the reason the check kept.
  async #hostGpuAdvisories(): Promise<readonly DriverAdvisory[]> {
    // why: a version that cannot be read is no reason to drop the other advisories `doctor` lists; the warning waits for a read that works.
    const answer = await this.#hostGpu.notUsable().catch(() => undefined);
    if (answer === undefined) return [];
    return [
      {
        code: "host-gpu-not-usable",
        message: `Android emulators on this worker draw on the CPU, because the host GPU check failed with ${answer.emulatorVersion}: ${withStop(answer.detail)} An emulator whose screen changes can use several CPU cores. Set android.emulator.gpu to host to use the GPU anyway, or to auto to stop this warning.`,
      },
    ];
  }

  // why: ADR 0078 §4 -- a setting no image meets is advice, never a refusal; only host-CPU images count, since the worker's default tag never picks another CPU's.
  async #defaultImageTagAdvisories(): Promise<readonly DriverAdvisory[]> {
    const tag = this.#services.defaultImageTag;
    if (tag === undefined) return [];
    const hostImages = this.#systemImages.builtForHost(await this.#systemImages.installedImages());
    if (hostImages.some((image) => image.tag === tag)) return [];
    const installed =
      [...new Set(hostImages.map((image) => image.tag))].sort().join(", ") || "none";
    return [
      {
        code: "default-image-tag-not-installed",
        message: `android.defaultImageTag is "${tag}", but no installed system image for this machine's CPU (${this.#services.hostAbi}) has that tag (installed for ${this.#services.hostAbi}: ${installed}). Android leases that name no image tag get the image they would get without it.`,
      },
    ];
  }

  async listManaged(): Promise<DriverReality> {
    return this.#deviceTable.listManaged();
  }

  async listCatalog(): Promise<DriverCatalogEntry> {
    return this.#catalog.listCatalog();
  }

  estimate(
    estimate: DriverEstimate & { readonly operation: "boot"; readonly device: DriverDevice },
    spec: DeviceSpec,
  ): Promise<number>;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number;
  estimate(estimate: DriverEstimate, spec: DeviceSpec): number | Promise<number> {
    switch (estimate.operation) {
      case "provision":
        return !spec.physical && this.#seeds.hasFreshSeed(spec)
          ? PROVISION_ESTIMATE_MS
          : SEED_MAKE_ESTIMATE_MS;
      case "boot":
        if (estimate.device === undefined) return COLD_BOOT_ESTIMATE_MS;
        return this.#emulator.bootEstimate(estimate.device, estimate.purpose, spec);
      case "reclaim":
        // why: the two clean levels price differently (the wipe strategy about five times the snapshot one);
        // the estimate follows the level asked for, never an average of the two.
        return virtualReclaimStrategy(estimate.clean) === "wipe"
          ? WIPE_RECLAIM_ESTIMATE_MS
          : SNAPSHOT_RECLAIM_ESTIMATE_MS;
    }
  }

  async componentFootprint(
    component: string,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentFootprint> {
    return {
      ...(await this.#publishedImages.installBytes(component, options.signal)),
      path: this.#services.sdk.root,
    };
  }

  availableComponents({ signal }: { readonly signal: AbortSignal }): Promise<ComponentOffer> {
    return offeredImages({
      processRunner: this.#services.processRunner,
      published: this.#publishedImages,
      sdk: this.#services.sdk,
      signal,
      systemImages: this.#systemImages,
    });
  }

  async findComponent(component: string): Promise<InstalledComponent | undefined> {
    return this.#systemImages.findComponent(component);
  }

  async installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult> {
    return this.#systemImages.installComponent(component, options);
  }

  async listComponents(): Promise<readonly DriverComponent[]> {
    return this.#systemImages.listComponents();
  }

  async removeComponent(
    receipt: ComponentReceipt,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentRemoval> {
    return removeListedComponent({
      list: () => this.#systemImages.listedImages(),
      platform: "android",
      receipt,
      remove: async ({ image }) => {
        const packageName = systemImagePackage(image.apiLevel, image.tag, image.abi);
        await this.#systemImages.uninstall(packageName, options);
        await this.#seeds.destroySeedsOf(packageName);
        return {};
      },
    });
  }
}

/**
 * why: #1586: a snapshot taken on netsim's shared Wi-Fi joins no network under the per-emulator router for about a minute, so a seed made before the flag is stale. A saved baseline's hash leaves it out: its owner cannot remake it, so it stays usable.
 */
function seedOnlyInputs(): string[] {
  return [`wifi=${WIFI_PER_EMULATOR_FLAGS.join(" ")}`];
}

function virtualReclaimStrategy(clean: "standard" | "full"): "snapshot" | "wipe" {
  return clean === "full" ? "wipe" : "snapshot";
}
