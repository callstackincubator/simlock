import { dirname, join } from "node:path";
import { AppDatabaseWatch } from "./app-database.js";
import {
  type ComponentInstallProgress,
  type ComponentFootprint,
  type ComponentInstallResult,
  type ComponentReceipt,
  type ComponentRemoval,
  type ExactDeviceRequest,
  type Driver,
  type DriverAdvisory,
  type DriverToolVersion,
  type DriverCatalogEntry,
  type DriverComponent,
  type DriverDevice,
  type DriverSource,
  DriverCrashError,
  type DriverEstimate,
  type DriverReality,
  type PhysicalDriverDevice,
  type PhysicalInspection,
  type ReclaimResult,
  type VirtualDriverDevice,
  isPhysicalDriverDevice,
  type EnrolledPhysical,
  type PresentPhysical,
  type InstalledComponent,
  type LegacyDevice,
  type ObservedDevice,
  type PassthroughCommand,
  type PassthroughContext,
  removeListedComponent,
  type DeviceClass,
  type DeviceMode,
  type DeviceSpec,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { type DeviceInputFactory } from "../../driver-api/io/input/index.js";
import { type AppFiles } from "../../driver-api/io/app-files/index.js";
import { type DeviceTcp } from "../../driver-api/io/tcp/index.js";
import { type ScreenCapture } from "../../driver-api/io/screen/index.js";
import { ensureOwnedRoot, type EnsureOwnedRootOptions } from "../device-root/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { ProcessEntry, ProcessTable } from "../../ports/supervision/index.js";
import { runAfterBoot, simulatorAppRunning, type AfterBoot } from "./boot-courtesies.js";
import { runCommand } from "./command-run.js";
import { BootLine } from "./boot-line.js";
import { SeedTurns } from "./seed-turns.js";
import { COMMAND_TIMEOUT_MS, Simctl } from "./simctl.js";
import { DeviceMarks } from "./marks.js";
import { SimulatorBoot } from "./simulator-boot.js";
import { DeviceHubPreferences } from "./devicehub.js";
import { DEFAULT_OVERRIDES_ROOT, SlimBoot, type SlimOptions } from "./slim-boot.js";
import { RuntimeComponents } from "./components.js";
import { SimulatorCatalog } from "./catalog.js";
import { Seeds } from "./seeds.js";

import {
  refuseDefaultSourcesLeftovers,
  refuseOwnSetLeftovers,
  refuseXcodeSetLeftovers,
} from "./device-set-leftovers.js";
import { NodeTreeArchive } from "../../ports/filesystem/index.js";
import { createIosAppFiles } from "./app-files.js";
import { createIosDeviceTcpFor } from "./device-tcp.js";
import { JailBoot, type JailedBoot } from "./jail-boot.js";
import { topmostRoot } from "./jail-root.js";
import { JailGrants } from "./jail-grants.js";
import { assertSandboxPlatform } from "./jail-platform.js";
import { jailBinDirectory, writeJailScripts } from "./jail-xcrun.js";
import { IosPhysicalHandler } from "./physical.js";
import { iosRuntimeVersionFromId } from "./runtime-version.js";
import { sourcesSetFor } from "./source-data.js";
import {
  cameraAdvisoriesFor,
  configuredDeviceRoot,
  configuredDeviceSet,
  createInputFor,
  createScreenCaptureFor,
  type IosSimctlDriverOptions,
  xcodeDeviceSetPath,
} from "./driver-options.js";

import { parseManagedDevices } from "./simctl-parse.js";

import { type IosDriverData, iosDriverData, requireIosPlatform } from "./simulator-data.js";
import { IOS_PASSTHROUGH_TOOLS, passthroughCommand } from "./passthrough-rules.js";
import { PublishedRuntimes } from "./published-runtimes.js";
import { IOS_RUNTIME_ASSET_ROOT } from "./runtime-images.js";
import { errorMessage } from "../../shared/error-message/index.js";

const DEFAULT_FULL_BOOT_TIMEOUT_MS = 300_000;
const PROVISION_ESTIMATE_MS = 500;
// why: A cold `simctl boot` to `bootstatus` measures roughly 30s on a fast, idle machine and up to
// a minute on a loaded or slower one. The upper end is the estimate, deliberately: this number
// is what a waiting requester is quoted, and quoting 30s to someone who then waits 60s is the
// failure mode #56 is about. The cost is that `Doctor`'s `provisioning` stall threshold widens
// with it -- see the note there on why that is the cheaper of the two errors.
const COLD_BOOT_ESTIMATE_MS = 60_000;
// why: measured, not guessed: a single `simctl erase` took ~34s in #43's investigation. A
// simulator is no longer erased -- a lease's end deletes it (ADR 0061 §2) -- but the number stays
// as the simulator "reclaim" estimate, which only widens `Doctor`'s stall threshold (#1204).
// A physical device reclaim uninstalls apps instead and has its own estimate below.
const ERASE_ESTIMATE_MS = 34_000;
const PHYSICAL_RECLAIM_ESTIMATE_MS = 90_000;

const IOS_DEFAULT_MODELS: Readonly<Partial<Record<DeviceClass, readonly string[]>>> = {
  phone: ["iPhone 17", "iPhone 16", "iPhone 15", "iPhone 14", "iPhone 13"],
  tablet: [
    "iPad Pro 11-inch (M5)",
    "iPad Pro 11-inch (M4)",
    "iPad Air 11-inch (M3)",
    "iPad (A16)",
    "iPad (10th generation)",
  ],
  tv: ["Apple TV 4K (3rd generation)", "Apple TV"],
  vision: ["Apple Vision Pro"],
  watch: [
    "Apple Watch Series 11 (46mm)",
    "Apple Watch Series 10 (46mm)",
    "Apple Watch Series 9 (45mm)",
  ],
};

/** why: a rename is cosmetic, so a hung `simctl rename` must not hold a lease's boot for as long as other commands get. */
const RENAME_TIMEOUT_MS = 5_000;

/** why: `simctl create` and the clone of a copy's data wait the same `ios.simulator.createTimeoutMs`. */
function createTimeoutOf(options: IosSimctlDriverOptions): number {
  return options.config?.simulator?.createTimeoutMs ?? COMMAND_TIMEOUT_MS;
}

async function refuseOppositeSetLeftovers(
  options: IosSimctlDriverOptions,
  deviceSet: "default" | "simlock",
): Promise<void> {
  if (deviceSet === "default") {
    await refuseOwnSetLeftovers(options.filesystem, join(options.simlockHome, "devices", "ios"));
    return;
  }
  await refuseDefaultSourcesLeftovers(
    options.filesystem,
    join(options.simlockHome, "devices", "ios-sources"),
  );
  if (options.coreSimulatorRoot !== undefined) {
    await refuseXcodeSetLeftovers(
      options.filesystem,
      xcodeDeviceSetPath(options),
      options.instanceId,
    );
  }
}

export class IosSimctlDriver implements Driver {
  readonly platform = "ios" as const;
  readonly defaultModels = IOS_DEFAULT_MODELS;
  readonly #clock: Clock;
  readonly #logger: Logger | undefined;
  readonly #publishedRuntimes: PublishedRuntimes;
  readonly #processRunner: ProcessRunner;
  readonly #cameraAdvisories: () => Promise<readonly DriverAdvisory[]>;
  readonly #physical: IosPhysicalHandler;
  readonly #simctl: Simctl;
  readonly #boot: SimulatorBoot;
  readonly #deviceHub: DeviceHubPreferences;
  readonly #marks: DeviceMarks;
  readonly #slimBoot: SlimBoot;
  readonly #catalog: SimulatorCatalog;
  readonly #simulatorNames = new Map<string, string>();
  readonly #components: RuntimeComponents;
  readonly #seeds: Seeds;
  readonly #appDatabase: AppDatabaseWatch;
  readonly #deviceRoot: string;
  readonly #cleanupOnly: boolean;
  readonly #rootOptions: EnsureOwnedRootOptions | undefined;
  readonly #slim: SlimOptions | undefined;
  readonly #fullBootTimeoutMs: number;
  readonly #config: IosSimctlDriverOptions["config"];
  readonly #afterBoot: AfterBoot;
  readonly #slimByDefault: boolean;
  readonly #seedTurns = new SeedTurns();
  readonly #bootLine: BootLine;
  readonly #jailBoot: JailBoot | undefined;
  readonly #jailGrants: JailGrants | undefined;
  readonly #simlockHome: string;

  private constructor(
    options: IosSimctlDriverOptions,
    deviceRoot: string,
    rootOptions: EnsureOwnedRootOptions | undefined,
    cleanupOnly: boolean,
  ) {
    this.#clock = options.clock;
    this.#cleanupOnly = cleanupOnly;
    this.#logger = options.logger;
    this.#publishedRuntimes = new PublishedRuntimes({
      clock: options.clock,
      logger: options.logger,
      processRunner: options.processRunner,
      reader: options.publishedLists,
    });
    this.#bootLine = new BootLine({
      clock: options.clock,
      limit: options.config?.simulator?.maxConcurrentBoots ?? 1,
      logger: options.logger,
    });
    this.#processRunner = options.processRunner;
    this.#simctl = new Simctl({
      clock: options.clock,
      createTimeoutMs: createTimeoutOf(options),
      deviceRoot,
      logger: options.logger,
      ownsDeviceSet: rootOptions !== undefined,
      processRunner: options.processRunner,
      seedTurns: this.#seedTurns,
    });
    this.#boot = new SimulatorBoot({
      clock: options.clock,
      simctl: this.#simctl,
    });
    this.#marks = new DeviceMarks({
      clock: options.clock,
      deviceRoot,
      filesystem: options.filesystem,
      idGenerator: options.idGenerator,
      instanceId: options.instanceId,
      ownsDeviceSet: rootOptions !== undefined,
    });
    this.#components = new RuntimeComponents({
      clock: options.clock,
      filesystem: options.filesystem,
      marks: this.#marks,
      processRunner: options.processRunner,
      simctl: this.#simctl,
    });
    this.#deviceHub = new DeviceHubPreferences({
      clock: options.clock,
      filesystem: options.filesystem,
      logger: options.logger,
      overridesRoot: options.launchdOverridesRoot ?? DEFAULT_OVERRIDES_ROOT,
      processRunner: options.processRunner,
    });
    this.#physical = new IosPhysicalHandler({
      filesystem: options.filesystem,
      idGenerator: options.idGenerator,
      invoke: (argv, timeoutMs) => this.#simctl.invokeXcrun(argv, timeoutMs),
      simlockHome: options.simlockHome,
    });
    this.#deviceRoot = deviceRoot;
    this.#appDatabase = new AppDatabaseWatch({
      deviceRoot,
      filesystem: options.filesystem,
      logger: options.logger,
    });
    this.#rootOptions = rootOptions;
    this.#slim = options.config?.slim;
    this.#fullBootTimeoutMs = options.config?.full?.bootTimeoutMs ?? DEFAULT_FULL_BOOT_TIMEOUT_MS;
    this.#config = options.config;
    this.#jailBoot = this.#jailBootFor(options, deviceRoot);
    this.#jailGrants = this.#jailGrantsFor(options);
    this.#simlockHome = options.simlockHome;
    this.#afterBoot = this.#afterBootFor(options);
    this.#slimByDefault = options.slimByDefault === true;
    this.#catalog = new SimulatorCatalog({
      clock: options.clock,
      simctl: this.#simctl,
      slim: this.#slim,
      slimByDefault: this.#slimByDefault,
    });
    this.#slimBoot = new SlimBoot({
      clock: options.clock,
      filesystem: options.filesystem,
      fullBootTimeoutMs: this.#fullBootTimeoutMs,
      logger: options.logger,
      onSlimmed: options.onSlimmed,
      onSlimSkipped: options.onSlimSkipped,
      overridesRoot: options.launchdOverridesRoot ?? DEFAULT_OVERRIDES_ROOT,
      simctl: this.#simctl,
      slim: this.#slim,
    });
    this.#seeds = new Seeds({
      boot: this.#boot,
      bootLine: this.#bootLine,
      clock: options.clock,
      cleanupOnly,
      createTimeoutMs: createTimeoutOf(options),
      slimBoot: this.#slimBoot,
      database: options.database,
      deviceHub: this.#deviceHub,
      deviceRoot,
      filesystem: options.filesystem,
      fullBootTimeoutMs: this.#fullBootTimeoutMs,
      idGenerator: options.idGenerator,
      instanceId: options.instanceId,
      logger: options.logger,
      logsRoot: options.logsRoot,
      marks: this.#marks,
      rootOptions,
      seedTurns: this.#seedTurns,
      simctl: this.#simctl,
      sourcesSet: sourcesSetFor(options.simlockHome, deviceRoot, rootOptions !== undefined),
      sqliteOpener: options.sqliteOpener,
    });
    this.screenCapture = createScreenCaptureFor(
      options,
      deviceRoot,
      rootOptions !== undefined,
      (udid) => this.#physical.phoneFacts(udid),
    );
    this.#cameraAdvisories = () =>
      cameraAdvisoriesFor(options, () => this.#physical.attachedPhones());
    this.input = createInputFor(options, deviceRoot, rootOptions !== undefined);
    this.#offerSettle(options.processTable);
    this.deviceTcp = createIosDeviceTcpFor(options, this.#sandboxTunnelsFor(options));
    this.appFiles = createIosAppFiles({
      archive: new NodeTreeArchive(options.filesystem),
      filesystem: options.filesystem,
      processRunner: options.processRunner,
      simctl: this.#simctl,
    });
  }

  /** why: ADR 0103 §6: a sandboxed worker's tunnels open a port through the jail's grants file, for the ports the config lists. */
  #sandboxTunnelsFor(options: IosSimctlDriverOptions) {
    const sandbox = options.config?.sandbox;
    if (this.#jailGrants === undefined || sandbox === undefined) return undefined;
    return {
      grants: this.#jailGrants,
      reversePorts: sandbox.reversePorts,
      rootPid: (udid: string) => this.#jailBoot?.rootPid(udid),
    };
  }

  /** why: a settle judges its copy from the process table; a driver given none offers no `settleSeed`, so core never asks it. */
  #offerSettle(processTable: ProcessTable | undefined): void {
    if (processTable === undefined) return;
    this.settleSeed = (sourceId, settleOptions) =>
      this.#seeds.settleSeed(processTable, sourceId, settleOptions);
  }

  #jailGrantsFor(options: IosSimctlDriverOptions): JailGrants | undefined {
    if (this.#jailBoot === undefined || options.jail === undefined) return undefined;
    return new JailGrants({
      clock: options.clock,
      filesystem: options.filesystem,
      jailDirectory: options.jail.directory,
      jailRoot: join(options.simlockHome, "jail"),
      processRunner: options.processRunner,
      rootPid: (udid) => this.#jailBoot?.rootPid(udid),
    });
  }

  #jailBootFor(options: IosSimctlDriverOptions, deviceRoot: string): JailBoot | undefined {
    const sandbox = options.config?.sandbox;
    if (sandbox?.enabled !== true || options.jail === undefined) return undefined;
    return new JailBoot({
      clock: options.clock,
      deviceRoot,
      filesystem: options.filesystem,
      idGenerator: options.idGenerator,
      jail: options.jail,
      processRunner: options.processRunner,
      processSupervisor: options.processSupervisor,
      processTable: options.processTable,
      reversePorts: sandbox.reversePorts,
      simctl: this.#simctl,
      simlockHome: options.simlockHome,
    });
  }

  #afterBootFor(options: IosSimctlDriverOptions): AfterBoot {
    return {
      silent: options.config?.simulator?.audio === false,
      headless: options.config?.simulator?.headless !== false,
      commands: {
        simctl: (args, timeoutMs) => this.#simctl.invoke(args, timeoutMs),
        open: (args, timeoutMs) =>
          runCommand(this.#processRunner, this.#clock, "open", args, timeoutMs),
      },
      onSilenceFailed: options.onSilenceFailed,
      onWindowFailed: options.onWindowFailed,
    };
  }

  readonly screenCapture: ScreenCapture | undefined;
  settleSeed?: NonNullable<Driver["settleSeed"]>;
  readonly input: DeviceInputFactory | undefined;
  readonly deviceTcp: DeviceTcp | undefined;
  readonly appFiles: AppFiles;

  /**
   * why: Establishes the device set this driver owns before it can be asked to do anything,
   * which is why construction is asynchronous: a driver that had not yet proven its root
   * would be a driver that can address devices it cannot prove are Simlock's, and every
   * later `--set` would be pointing at an unvalidated path. An `OwnedRootError` here is
   * the fail-closed path -- the caller skips iOS entirely rather than falling back to the
   * machine's default device set (safety rule 9).
   */
  static create(options: IosSimctlDriverOptions): Promise<IosSimctlDriver> {
    return this.#create(options, false);
  }

  static async createForCleanup(options: IosSimctlDriverOptions): Promise<Driver> {
    const driver = await this.#create(options, true);
    return Object.assign(driver, {
      cleanupInterruptedSources: () => driver.#seeds.cleanupInterruptedSources(),
    });
  }

  static async #create(
    options: IosSimctlDriverOptions,
    cleanupOnly: boolean,
  ): Promise<IosSimctlDriver> {
    const deviceSet = configuredDeviceSet(options);
    if (options.config?.sandbox?.enabled === true) {
      await assertSandboxPlatform(options, deviceSet);
      await writeJailScripts(options.filesystem, {
        jailDirectory: options.jail?.directory ?? "",
        simlockHome: options.simlockHome,
      });
    }
    if (!cleanupOnly) await refuseOppositeSetLeftovers(options, deviceSet);
    if (deviceSet === "default") {
      return new IosSimctlDriver(options, xcodeDeviceSetPath(options), undefined, cleanupOnly);
    }
    const rootOptions: EnsureOwnedRootOptions = {
      filesystem: options.filesystem,
      idGenerator: options.idGenerator,
      instanceId: options.instanceId,
      mustExist: cleanupOnly,
      path: configuredDeviceRoot(options),
      platform: "ios",
      ...(options.uid === undefined ? {} : { uid: options.uid }),
      ...(options.pid === undefined ? {} : { pid: options.pid }),
    };
    const deviceRoot = await ensureOwnedRoot(rootOptions);

    const driver = new IosSimctlDriver(options, deviceRoot, rootOptions, cleanupOnly);
    await driver.#releaseLeftoverGrants();
    return driver;
  }

  get deviceRoot(): string {
    return this.#deviceRoot;
  }

  /**
   * why: The same call `create` made, with the same arguments, because the proof *is* that call:
   * a cheaper second check here would be a second validator, free to drift from the one
   * every start is judged by. It is asked for immediately before Simlock destroys anything
   * inside this set, since between then and startup the path can have become a symlink, or
   * a `mv` can have left the user's own device set standing where this one was.
   */
  async revalidateRoot(device?: DriverDevice): Promise<void> {
    if (this.#rootOptions === undefined) {
      // why: Xcode's set has no owned root (ADR 0048 §2): the proof for one of its simulators is its durable mark, read again here and never trusted from the listing.
      if (
        device !== undefined &&
        !(await this.#marks.isMarkedByThisInstance(iosDriverData(device).udid))
      ) {
        throw new Error(
          `Refusing to delete ${iosDriverData(device).udid}: its durable mark does not name this instance`,
        );
      }
      return;
    }
    await ensureOwnedRoot(this.#rootOptions);
  }

  resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    return this.#catalog.resolveSpec(request);
  }

  async componentFootprint(
    component: string,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentFootprint> {
    return {
      ...(await this.#publishedRuntimes.installBytes(component, options.signal)),
      path: IOS_RUNTIME_ASSET_ROOT,
    };
  }

  async findComponent(
    component: string,
    options: { readonly signal: AbortSignal } = { signal: new AbortController().signal },
  ): Promise<InstalledComponent | undefined> {
    const found = await this.#components.findComponent(component, (named) =>
      this.#publishedRuntimes.releaseOf(named, options.signal),
    );
    // why: a runtime found installed that no Simlock install put there (Xcode did) is one a kept catalog may not list yet.
    if (found !== undefined) this.#catalog.forgetCatalog();
    return found;
  }

  installComponent(
    component: string,
    options: {
      readonly onProgress: (progress: ComponentInstallProgress) => void;
      readonly signal: AbortSignal;
    },
  ): Promise<ComponentInstallResult> {
    return this.#components
      .installComponent(component, options)
      .finally(() => this.#catalog.forgetCatalog());
  }

  listComponents(): Promise<readonly DriverComponent[]> {
    return this.#components.listComponents();
  }

  async removeComponent(
    receipt: ComponentReceipt,
    options: { readonly signal: AbortSignal },
  ): Promise<ComponentRemoval> {
    return removeListedComponent({
      list: () => this.#components.listedImages(),
      platform: this.platform,
      receipt,
      remove: async (listed) => {
        try {
          await this.#seeds.destroySeedsOf(listed.image.runtimeIdentifier);
          return await this.#components.removeImage(listed, options.signal);
        } finally {
          this.#catalog.forgetCatalog();
        }
      },
    });
  }

  async ensureSeed(spec: VirtualSpec): ReturnType<NonNullable<Driver["ensureSeed"]>> {
    requireIosPlatform(spec.platform);
    return this.#seeds.ensureSeed(await this.#catalog.resolvedSpec(spec));
  }

  async needsSeedMake(spec: VirtualSpec): Promise<boolean> {
    requireIosPlatform(spec.platform);
    return this.#seeds.needsSeedMake(await this.#catalog.resolvedSpec(spec));
  }

  listSources(): Promise<readonly DriverSource[]> {
    return this.#seeds.listSources();
  }

  saveSource(device: VirtualDriverDevice): Promise<{ sourceId: string; sizeBytes?: number }> {
    return this.#seeds.saveSource(device);
  }

  destroySource(sourceId: string): Promise<void> {
    return this.#seeds.destroySource(sourceId);
  }

  async provision(
    spec: VirtualSpec,
    options?: { readonly source?: string; readonly signal?: AbortSignal },
  ): Promise<DriverDevice> {
    requireIosPlatform(spec.platform);
    const resolved = await this.#catalog.resolvedSpec(spec);
    const device = await this.#seeds.provision(resolved, options);
    const data = iosDriverData(device);
    this.#simulatorNames.set(data.udid, data.name);
    return device;
  }

  async makeReady(
    device: DriverDevice,
    options: {
      readonly purpose: "prepare" | "recover";
      readonly mode: DeviceMode;
      readonly except?: readonly string[];
      readonly needs?: readonly string[];
      readonly label?: string;
    },
  ): Promise<DriverDevice> {
    const data = iosDriverData(device);
    if (options.purpose === "prepare") {
      await this.#rename(data.udid, options.label ?? data.name);
    }
    if (this.#rootOptions === undefined) await this.#deviceHub.disablePasteboardSync(data.udid);
    const { plan, bootstatusTimeoutMs } = this.#slimBoot.plan(data, options);
    const write =
      plan.kind === "apply"
        ? await this.#slimBoot.writeOverrides(data.udid, plan.slim, options.except, options.needs)
        : undefined;

    const jailed = await this.#jailBoot?.prepare(data.udid, data.runtimeId);
    const databases =
      options.purpose === "prepare" ? await this.#appDatabase.before(data.udid) : undefined;
    return this.#bootLine.take(data.udid, async () => {
      await this.#boot.bootAndWait(
        data.udid,
        device.deviceId,
        bootstatusTimeoutMs,
        undefined,
        jailed?.environment,
      );
      await this.#afterJailedBoot(data.udid, jailed, options.purpose);
      await this.#appDatabase.after(data.udid, data.runtimeId, databases);
      await runAfterBoot(this.#afterBoot, data.udid, device.deviceId);
      return this.#slimBoot.settle(device, data, plan, write);
    });
  }

  slimTurnsOff(needs: readonly string[]): boolean {
    return this.#slimBoot.turnsOff(needs);
  }

  /** why: a warm lease's simulator is named in place, with no boot (#2079). */
  async nameForLease(device: DriverDevice, label: string): Promise<void> {
    await this.#rename(iosDriverData(device).udid, label);
  }

  /** why: a crash leaves port grants whose tunnels no daemon holds any more (ADR 0103 §6). */
  async #releaseLeftoverGrants(): Promise<void> {
    await this.#jailGrants?.releaseLeftovers();
  }

  /** why: the tunnels a lease holds open outlive its simulator's boot, so the grants come back after the boot; a grant the library does not apply costs that tunnel its port and is logged, not the boot. */
  async #regrant(udid: string): Promise<void> {
    for (const { port, error } of (await this.#jailGrants?.reissue(udid)) ?? []) {
      this.#logger?.warn(
        `could not grant port ${String(port)} of the open tunnels of ${udid} again: ${errorMessage(error)}`,
      );
    }
  }

  /** why: a sandboxed boot is checked at once, and only a recovery boot gives its tunnels their grants back: a preparation boot has none open. */
  async #afterJailedBoot(
    udid: string,
    jailed: JailedBoot | undefined,
    purpose: "prepare" | "recover",
  ): Promise<void> {
    if (jailed === undefined) return;
    await this.#verifyJailed(udid, jailed);
    if (purpose === "recover") await this.#regrant(udid);
  }

  /** why: a simulator the sandbox did not take is shut down before the boot fails, so no booted simulator is left without it (ADR 0103 §2). */
  async #verifyJailed(udid: string, jailed: JailedBoot): Promise<void> {
    try {
      await this.#jailBoot?.verify(udid, jailed);
    } catch (error: unknown) {
      await this.#simctl.bestEffortShutdown(udid);
      throw error;
    }
  }

  /**
   * why: a lease's label is the simulator's name while the lease boots it, and any other prepare
   * boot names it back to its own stored name, so a label never outlives its lease. A rename
   * that fails or hangs is logged only: the lease must not wait on a cosmetic name.
   */
  async #rename(udid: string, name: string): Promise<void> {
    if (this.#simulatorNames.get(udid) === name) return;
    const args = ["rename", udid, name];
    const warn = (reason: string): void =>
      this.#logger?.warn(`could not rename ${udid} to ${name}: ${reason}`);
    try {
      const outcome = await this.#simctl.invoke(args, RENAME_TIMEOUT_MS);
      if (outcome.kind === "timed-out") {
        warn(`timed out after ${String(RENAME_TIMEOUT_MS)}ms`);
      } else if (outcome.result.code !== 0) {
        warn(outcome.result.stderr.trim());
      } else {
        this.#simulatorNames.set(udid, name);
        return;
      }
    } catch (error: unknown) {
      warn(errorMessage(error));
    }
    this.#simulatorNames.delete(udid);
  }

  async reclaim(
    device: DriverDevice,
    _options: { readonly clean: "standard" | "full" },
  ): Promise<ReclaimResult> {
    if (isPhysicalDriverDevice(device)) return this.#physical.reclaim(device);
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  reclaimStrategy(
    device: DriverDevice,
    _options: { readonly clean: "standard" | "full" },
  ): "uninstall" {
    if (isPhysicalDriverDevice(device)) return "uninstall";
    throw new DriverCrashError("virtual devices are not reclaimed");
  }

  async shutdown(device: DriverDevice): Promise<void> {
    await this.#simctl.shutdown(iosDriverData(device).udid);
  }

  async destroy(device: DriverDevice): Promise<void> {
    const data = iosDriverData(device);
    const strays = await this.#jailBoot?.programsInFolder(data.udid);
    await this.#simctl.bestEffortShutdown(data.udid);
    if (this.#cleanupOnly) await this.revalidateRoot(device);
    await this.#simctl.delete(data.udid);
    if (strays !== undefined) this.#jailBoot?.killRunning(strays);
    await this.#forgetJail(data.udid);
    if (this.#rootOptions === undefined)
      await this.#deviceHub.removePasteboardPreference(data.udid);
    await this.#slimBoot.removeOverrides(data.udid);
    await this.#seeds.deleteLogFolder(data.udid);
  }

  /** why: the jail folder (S1-S3) outlives `simctl delete` like the overrides folder, so a failed removal is logged and never fails a destroy that already deleted the simulator. */
  async #forgetJail(udid: string): Promise<void> {
    try {
      await this.#jailBoot?.forget(udid);
    } catch (error: unknown) {
      this.#logger?.warn(`could not remove the jail folder of ${udid}: ${errorMessage(error)}`);
    }
  }

  /** why: ADR 0103 §2 (X4): the pid of the root `launchd_sim` the last passing sandbox check of a simulator found, the identity of its boot; `undefined` on a worker without the sandbox. */
  jailRootPid(udid: string): number | undefined {
    return this.#jailBoot?.rootPid(udid);
  }

  /** why: the CPU figures add up the tree of the simulator's `launchd_sim`, found by its folder in the command line. */
  cpuRoot(device: VirtualDriverDevice, processes: readonly ProcessEntry[]): number | undefined {
    return topmostRoot(processes, join(this.#deviceRoot, iosDriverData(device).udid));
  }

  async findLegacy(driverDeviceId: string): Promise<LegacyDevice | undefined> {
    // why: Under Xcode's set the default set is the driver's own, so no device is "pre-root"
    // there, and a lost mark stays a report-only finding instead of a deletable legacy device.
    if (this.#rootOptions === undefined) return undefined;
    const result = await this.#simctl.runLegacy(["list", "-j", "devices"], COMMAND_TIMEOUT_MS);
    const found = parseManagedDevices(JSON.parse(result.stdout) as unknown).find(
      (device) => device.udid === driverDeviceId,
    );
    if (found === undefined) {
      return undefined;
    }

    return {
      device: {
        address: found.udid,
        deviceId: found.udid,
        driverData: {
          deviceTypeId: "",
          name: found.name,
          runtimeId: "",
          udid: found.udid,
        } satisfies IosDriverData,
      },
      ...(found.dataPath === undefined ? {} : { path: dirname(found.dataPath) }),
    };
  }

  async destroyLegacy(device: DriverDevice): Promise<void> {
    const { udid } = iosDriverData(device);
    // why: Best effort: a device that is already shut down reports a failure unrelated to the delete.
    await this.#simctl.invokeLegacy(["shutdown", udid], COMMAND_TIMEOUT_MS);
    await this.#simctl.runLegacy(["delete", udid], COMMAND_TIMEOUT_MS);
    await this.#slimBoot.removeOverrides(udid);
    await this.#seeds.deleteLogFolder(udid);
  }

  async listPresentPhysical(
    enrolled: readonly EnrolledPhysical[],
  ): Promise<readonly PresentPhysical[]> {
    return this.#physical.listPresent(enrolled.map((entry) => entry.driverDeviceId));
  }

  async listAttachedPhysical(): Promise<readonly string[]> {
    return this.#physical.listAttached();
  }

  async inspectPhysical(id: string): Promise<PhysicalInspection> {
    return this.#physical.inspect(id);
  }

  async listManaged(): Promise<DriverReality> {
    const result = await this.#simctl.run(["list", "-j", "devices"], COMMAND_TIMEOUT_MS);
    const throwaways = this.#seeds.makingThrowaways();
    const listed = parseManagedDevices(JSON.parse(result.stdout) as unknown).filter(
      (device) => !throwaways.has(device.udid),
    );
    // why: Xcode's set also holds the user's own simulators and other Simlocks'; only a
    // durable mark naming this instance proves a simulator here is ours.
    const parsed =
      this.#rootOptions !== undefined
        ? listed
        : (
            await Promise.all(
              listed.map(async (device) =>
                (await this.#marks.isMarkedByThisInstance(device.udid)) ? [device] : [],
              ),
            )
          ).flat();
    const inspected = await this.#jailBoot?.inspect(
      parsed.filter((device) => device.runState === "running"),
    );
    const verdicts = inspected?.verdicts ?? new Map<string, boolean>();
    for (const rebooted of inspected?.rebooted ?? []) await this.#regrant(rebooted);
    const devices: ObservedDevice[] = await Promise.all(
      parsed.map(async (device) => {
        const mark = await this.#marks.readMark(device.udid);
        return {
          address: device.udid,
          deviceId: device.udid,
          driverData: {
            deviceTypeId: "",
            name: device.name,
            runtimeId: "",
            udid: device.udid,
          } satisfies IosDriverData,
          runState: device.runState,
          ...(mark !== undefined ? { mark } : {}),
          ...(verdicts.has(device.udid) ? { sandboxed: verdicts.get(device.udid) === true } : {}),
        };
      }),
    );
    const processes = devices.filter((device) => device.runState === "running");
    return { devices, processes };
  }

  oldestRuntime(model: string): Promise<string | undefined> {
    return this.#catalog.oldestRuntime(model);
  }

  listCatalog(options?: { readonly fresh?: boolean }): Promise<DriverCatalogEntry> {
    return this.#catalog.listCatalog(options);
  }

  estimate(estimate: DriverEstimate, spec: DeviceSpec): number {
    switch (estimate.operation) {
      case "provision":
        return PROVISION_ESTIMATE_MS;
      case "boot":
        return COLD_BOOT_ESTIMATE_MS;
      case "reclaim":
        if (spec.physical) return PHYSICAL_RECLAIM_ESTIMATE_MS;
        return ERASE_ESTIMATE_MS;
    }
  }

  async advisories(): Promise<readonly DriverAdvisory[]> {
    return [
      ...(await this.#components.cacheAdvisories()),
      ...(await this.#catalog.slimAdvisories()),
      ...(await this.#simulatorAppAdvisories()),
      ...this.#deviceHub.advisories(),
      ...(await this.#cameraAdvisories()),
    ];
  }

  async #simulatorAppAdvisories(): Promise<readonly DriverAdvisory[]> {
    // why: only the default set can show Simulator.app the simulators this driver leases.
    if (this.#rootOptions !== undefined) return [];
    const running = await simulatorAppRunning({
      pgrep: (args, timeoutMs) =>
        runCommand(this.#processRunner, this.#clock, "/usr/bin/pgrep", args, timeoutMs),
    });
    if (!running) return [];
    return [
      {
        code: "simulator-app-clipboard-sync",
        message:
          "Simulator.app is running and syncs the Mac clipboard into every simulator it shows, whatever DeviceHub's setting says; quit it or turn off Simulator > Edit > Automatically Sync Pasteboard.",
      },
    ];
  }

  toolVersions(): Promise<readonly DriverToolVersion[]> {
    return this.#components.toolVersions();
  }

  virtualLeaseEnvironment(): Readonly<Record<string, string>> {
    return this.#rootOptions === undefined ? {} : { SIMLOCK_IOS_DEVICE_SET: this.#deviceRoot };
  }

  agentDeviceEnvironment(): Readonly<Record<string, string>> {
    return this.#jailBoot === undefined
      ? {}
      : { SIMLOCK_IOS_XCRUN_DIR: jailBinDirectory(this.#simlockHome) };
  }

  leaseEnvironment(device: DriverDevice): Readonly<Record<string, string>> {
    if (isPhysicalDriverDevice(device)) return { SIMLOCK_DEVICE_UDID: device.deviceId };
    return this.virtualLeaseEnvironment();
  }

  readonly passthroughTools = IOS_PASSTHROUGH_TOOLS;

  passthrough(
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand> {
    return passthroughCommand(
      tool,
      device,
      args,
      context,
      (a) => this.#simctl.scopedArgv(a),
      this.#config?.sandbox?.enabled === true
        ? {
            grantFolder: async (udid, folder) => {
              await this.#jailGrants?.grantFolder(udid, folder);
            },
          }
        : undefined,
    );
  }
}

export { iosRuntimeVersionFromId };

export type { SilenceFailedFact, WindowFailedFact } from "./boot-courtesies.js";
export type { IosSimctlDriverOptions } from "./driver-options.js";
export { supportsPersistentSlim, type SlimmedFact, type SlimSkippedFact } from "./slim-boot.js";
export { type IosDriverConfig, defaultIosDeviceRoot, iosDriverConfig } from "./definition.js";
export { iosDeviceDataTable, iosDeviceDataTableOf } from "./device-data.js";
import { iosShared, type IosServices } from "./modules.js";
import type { PlatformDriverShared } from "../platform/index.js";
export { iosBackendModules, iosShared, type IosServices } from "./modules.js";

/** why: the options the iOS driver is built over, under a name that no class carries, so the composition root names no iOS class. */
export type IosServicesOptions = IosSimctlDriverOptions;

/**
 * why: ADR 0131 I12: what the iOS platform lends to its backend modules and to the platform driver, built once; the composition root hands it on and names no iOS class. An `OwnedRootError` or `SandboxRejectedError` is the platform's refusal, as before.
 */
export async function createIosServices(
  options: IosSimctlDriverOptions,
): Promise<{ readonly services: IosServices; readonly shared: PlatformDriverShared }> {
  const driver = await IosSimctlDriver.create(options);
  return { services: { driver }, shared: iosShared(driver) };
}

/** why: #2118: the driver nuke uses over a set whose platform driver was refused; it serves no lease and belongs to no platform driver. */
export function createIosCleanupDriver(options: IosSimctlDriverOptions): Promise<Driver> {
  return IosSimctlDriver.createForCleanup(options);
}
export { IOS_DOWNLOAD_FLOOR_VERSION } from "./runtime-versions.js";
export { iosSourceDataOwner } from "./source-data.js";
export { iosPrerequisites } from "./prerequisites.js";
export { labelsFor, SLIM_CATEGORIES, slimSignature } from "./slim-labels.js";
// fallow-ignore-next-line unused-export -- the one way another module reaches the feature map; the lease field (#2104) reads it.
export { SLIM_FEATURES } from "./slim-features.js";
// fallow-ignore-next-line unused-type -- as `SLIM_FEATURES`.
export type { SlimFeature } from "./slim-features.js";

export { IOS_PASSTHROUGH_TOOLS } from "./passthrough-rules.js";
export { REFUSED_SIMCTL_VERBS } from "./passthrough-rules.js";
export { CALLER_SUPPLIED_SCOPE_FLAGS } from "./passthrough-rules.js";
export { SHUTDOWN_ALL_TARGET } from "./passthrough-rules.js";
export { BOOTED_TARGET, BOOTED_REFUSED_VERBS } from "./passthrough-rules.js";
export { REFUSED_RUNTIME_OPERATION } from "./passthrough-rules.js";
