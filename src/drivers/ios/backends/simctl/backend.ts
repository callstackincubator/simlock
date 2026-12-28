import { dirname, join } from "node:path";
import { AppDatabaseWatch } from "./app-database.js";
import {
  type ComponentFootprint,
  type ComponentInstallProgress,
  type ComponentInstallResult,
  type ComponentOffer,
  type ComponentReceipt,
  type ComponentRemoval,
  type ExactDeviceRequest,
  type Driver,
  type DriverAdvisory,
  type DriverCatalogEntry,
  type DriverComponent,
  type DriverDevice,
  type DriverSource,
  type DriverEstimate,
  type DriverReality,
  type VirtualDriverDevice,
  type InstalledComponent,
  type LegacyDevice,
  type ObservedDevice,
  type PassthroughCommand,
  type PassthroughContext,
  removeListedComponent,
  type DeviceMode,
  type VirtualSpec,
} from "../../../../driver-api/index.js";
import { type AppFiles } from "../../../../driver-api/io/app-files/index.js";
import { type DeviceTcp } from "../../../../driver-api/io/tcp/index.js";
import { ensureOwnedRoot, type EnsureOwnedRootOptions } from "../../../device-root/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import type { ProcessEntry, ProcessTable } from "../../../../ports/supervision/index.js";
import { runAfterBoot, simulatorAppRunning, type AfterBoot } from "./boot-courtesies.js";
import { runCommand } from "../../command-run.js";
import { BootLine } from "./boot-line.js";
import { SeedTurns } from "./seed-turns.js";
import { COMMAND_TIMEOUT_MS, Simctl } from "./simctl.js";
import { DeviceMarks } from "./marks.js";
import { SimulatorBoot } from "./simulator-boot.js";
import { DeviceHubPreferences } from "./devicehub.js";
import { DEFAULT_OVERRIDES_ROOT, SlimBoot } from "./slim-boot.js";
import { RuntimeComponents } from "./components.js";
import { SimulatorCatalog } from "./catalog.js";
import { Seeds } from "./seeds.js";

import { NodeTreeArchive } from "../../../../ports/filesystem/index.js";
import { createIosAppFiles } from "./app-files.js";
import { createIosDeviceTcpFor } from "./device-tcp.js";
import { JailBoot, type JailedBoot } from "./jail-boot.js";
import { topmostRoot } from "./jail-root.js";
import { JailGrants } from "./jail-grants.js";
import { jailBinDirectory } from "./jail-xcrun.js";
import { sourcesSetFor } from "./source-data.js";
import type { IosServices } from "../../services.js";
import { simctlConfigOf } from "./definition.js";
import { simctlPassthrough } from "./passthrough-rules.js";

import { parseManagedDevices } from "./simctl-parse.js";

import { type IosDriverData, iosDriverData, requireIosPlatform } from "./simulator-data.js";
import { offeredRuntimes } from "./offered-runtimes.js";
import { PublishedRuntimes } from "./published-runtimes.js";
import { IOS_RUNTIME_ASSET_ROOT } from "./runtime-images.js";
import { errorMessage } from "../../../../shared/error-message/index.js";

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
/** why: a rename is cosmetic, so a hung `simctl rename` must not hold a lease's boot for as long as other commands get. */
const RENAME_TIMEOUT_MS = 5_000;

/** why: `simctl create` and the clone of a copy's data wait the same `ios.simulator.createTimeoutMs`. */
function createTimeoutOf(options: IosServices): number {
  return simctlConfigOf(options.config).simulator?.createTimeoutMs ?? COMMAND_TIMEOUT_MS;
}

/** why: the backend's settings with their defaults, so the constructor only wires. */
function settingsOf(options: IosServices) {
  const { full, sandbox, simulator, slim } = simctlConfigOf(options.config);
  const fullBootTimeoutMs = full?.bootTimeoutMs ?? DEFAULT_FULL_BOOT_TIMEOUT_MS;
  return {
    fullBootTimeoutMs,
    maxConcurrentBoots: simulator?.maxConcurrentBoots ?? 1,
    sandboxed: sandbox?.enabled === true,
    slimBootTimeoutMs: slim?.bootTimeoutMs ?? fullBootTimeoutMs,
  };
}

/** why: ADR 0131 I12: the simulators of the platform's device set: their boots, slimming, sandbox, seeds and runtimes. */
export class SimctlBackend {
  readonly #clock: Clock;
  readonly #logger: Logger | undefined;
  readonly #publishedRuntimes: PublishedRuntimes;
  readonly #processRunner: ProcessRunner;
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
  readonly #fullBootTimeoutMs: number;
  readonly #sandboxed: boolean;
  readonly #afterBoot: AfterBoot;
  readonly #slimByDefault: boolean;
  readonly #seedTurns = new SeedTurns();
  readonly #bootLine: BootLine;
  readonly #jailBoot: JailBoot | undefined;
  readonly #jailGrants: JailGrants | undefined;
  readonly #simlockHome: string;

  constructor(options: IosServices, { cleanupOnly }: { readonly cleanupOnly: boolean }) {
    const { deviceRoot, rootOptions } = options;
    const settings = settingsOf(options);
    const overridesRoot = options.launchdOverridesRoot ?? DEFAULT_OVERRIDES_ROOT;
    this.#clock = options.clock;
    this.#cleanupOnly = cleanupOnly;
    this.#logger = options.logger;
    this.#publishedRuntimes = new PublishedRuntimes({
      clock: options.clock,
      hostArch: options.hostArch,
      logger: options.logger,
      processRunner: options.processRunner,
      reader: options.publishedLists,
    });
    this.#bootLine = new BootLine({
      clock: options.clock,
      limit: settings.maxConcurrentBoots,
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
      overridesRoot,
      processRunner: options.processRunner,
    });
    this.#deviceRoot = deviceRoot;
    this.#appDatabase = new AppDatabaseWatch({
      deviceRoot,
      filesystem: options.filesystem,
      logger: options.logger,
    });
    this.#rootOptions = rootOptions;
    this.#fullBootTimeoutMs = settings.fullBootTimeoutMs;
    this.#sandboxed = settings.sandboxed;
    this.#jailBoot = this.#jailBootFor(options, deviceRoot);
    this.#jailGrants = this.#jailGrantsFor(options);
    this.#simlockHome = options.simlockHome;
    this.#afterBoot = this.#afterBootFor(options);
    this.#slimByDefault = options.slimByDefault === true;
    this.#catalog = new SimulatorCatalog({
      clock: options.clock,
      simctl: this.#simctl,
      slimByDefault: this.#slimByDefault,
      slimming: options.slimming,
    });
    this.#slimBoot = new SlimBoot({
      deviceSet: rootOptions === undefined ? undefined : deviceRoot,
      filesystem: options.filesystem,
      fullBootTimeoutMs: this.#fullBootTimeoutMs,
      logger: options.logger,
      onSlimmed: options.onSlimmed,
      onSlimSkipped: options.onSlimSkipped,
      overridesRoot,
      slimBootTimeoutMs: settings.slimBootTimeoutMs,
      slimming: options.slimming,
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
  #sandboxTunnelsFor(options: IosServices) {
    const sandbox = simctlConfigOf(options.config).sandbox;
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

  #jailGrantsFor(options: IosServices): JailGrants | undefined {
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

  #jailBootFor(options: IosServices, deviceRoot: string): JailBoot | undefined {
    const sandbox = simctlConfigOf(options.config).sandbox;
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

  #afterBootFor(options: IosServices): AfterBoot {
    return {
      silent: simctlConfigOf(options.config).simulator?.audio === false,
      headless: simctlConfigOf(options.config).simulator?.headless !== false,
      commands: {
        simctl: (args, timeoutMs) => this.#simctl.invoke(args, timeoutMs),
        open: (args, timeoutMs) =>
          runCommand(this.#processRunner, this.#clock, "open", args, timeoutMs),
      },
      clock: options.clock,
      onSilenceFailed: options.onSilenceFailed,
      onWindowFailed: options.onWindowFailed,
    };
  }

  settleSeed?: NonNullable<Driver["settleSeed"]>;
  readonly deviceTcp: DeviceTcp | undefined;
  readonly appFiles: AppFiles;

  /** why: ADR 0128: a simulator nuke deletes is proven ours again just before: the owned set, or, in Xcode's set (ADR 0048 §2), its durable mark, never trusted from the listing. */
  async revalidate(device?: DriverDevice): Promise<void> {
    if (this.#rootOptions !== undefined) {
      await ensureOwnedRoot(this.#rootOptions);
      return;
    }
    if (device === undefined) return;
    const { udid } = iosDriverData(device);
    if (!(await this.#marks.isMarkedByThisInstance(udid))) {
      throw new Error(`Refusing to delete ${udid}: its durable mark does not name this instance`);
    }
  }

  cleanupInterruptedSources(): Promise<void> {
    return this.#seeds.cleanupInterruptedSources();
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

  availableComponents({ signal }: { readonly signal: AbortSignal }): Promise<ComponentOffer> {
    return offeredRuntimes({
      loadCatalog: () => this.#simctl.loadCatalog(),
      published: this.#publishedRuntimes,
      signal,
    });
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
      platform: "ios",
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
    const write = await this.#slimBoot.write(data.udid, plan, options);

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
  async releaseLeftoverGrants(): Promise<void> {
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

  async shutdown(device: DriverDevice): Promise<void> {
    await this.#simctl.shutdown(iosDriverData(device).udid);
  }

  async destroy(device: DriverDevice): Promise<void> {
    const data = iosDriverData(device);
    const strays = await this.#jailBoot?.programsInFolder(data.udid);
    await this.#simctl.bestEffortShutdown(data.udid);
    if (this.#cleanupOnly) await this.revalidate(device);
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

  estimate(estimate: DriverEstimate): number {
    switch (estimate.operation) {
      case "provision":
        return PROVISION_ESTIMATE_MS;
      case "boot":
        return COLD_BOOT_ESTIMATE_MS;
      case "reclaim":
        return ERASE_ESTIMATE_MS;
    }
  }

  async advisories(): Promise<readonly DriverAdvisory[]> {
    return [
      ...(await this.#components.cacheAdvisories()),
      ...(await this.#catalog.slimAdvisories()),
      ...(await this.#simulatorAppAdvisories()),
      ...this.#deviceHub.advisories(),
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

  leaseEnvironment(): Readonly<Record<string, string>> {
    return this.#rootOptions === undefined ? {} : { SIMLOCK_IOS_DEVICE_SET: this.#deviceRoot };
  }

  agentDeviceEnvironment(): Readonly<Record<string, string>> {
    return this.#jailBoot === undefined
      ? {}
      : { SIMLOCK_IOS_XCRUN_DIR: jailBinDirectory(this.#simlockHome) };
  }

  passthrough(
    tool: string,
    device: VirtualDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand> {
    return simctlPassthrough(
      tool,
      device,
      args,
      context,
      (a) => this.#simctl.scopedArgv(a),
      this.#sandboxed
        ? {
            grantFolder: async (udid, folder) => {
              await this.#jailGrants?.grantFolder(udid, folder);
            },
          }
        : undefined,
    );
  }
}
