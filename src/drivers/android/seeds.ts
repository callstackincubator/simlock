import { basename, join } from "node:path";

import {
  BootTimeoutError,
  DiskSpaceGuard,
  DriverCrashError,
  type DriverDevice,
  type DriverSettleResult,
  type DriverSource,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { IdleWatch, type SignalReading } from "../idle-watch.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessHandle, ProcessRunner } from "../../ports/process/index.js";
import type { ProcessTable } from "../../ports/supervision/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import {
  ADB_DEVICES_TIMEOUT_MS,
  AVDMANAGER_TIMEOUT_MS,
  SEED_AVD_NAME,
  type AdbTools,
} from "./adb-tools.js";
import {
  assertLibraryProfileWritable,
  iniValues,
  readRecordedGraphics,
  sameGraphics,
  type AvdConfig,
  type Graphics,
} from "./avd-config.js";
import type { Catalog } from "./catalog.js";
import type { ConsolePorts } from "./console-ports.js";
import type { AndroidDriverData, DeviceState, SystemImage } from "./data.js";
import type { DeviceProfile } from "./device-profile-source.js";
import type { DeviceTable } from "./device-table.js";
import { SIGKILL_REAP_TIMEOUT_MS, type Emulator } from "./emulator.js";
import { HostGpuRefused, type AdapterTrial, type HostGpu } from "./host-gpu.js";
import { anyRunning, emulatorPidsOnPort } from "./emulator-pids.js";
import { OWNERSHIP_PROBE_TIMEOUT_MS, type Ownership } from "./ownership.js";
import { SeedTurns } from "./seed-turns.js";
import { AndroidSourceTable, type SourceRow } from "./source-data.js";
import { systemImagePackage, type SystemImages } from "./system-images.js";
import { errorMessage } from "../../shared/error-message/index.js";

// why: Saving the boot snapshot writes the whole guest RAM and disk to the host, far slower than
// the console's other commands; past this the emulator's console is taken as hung (#1138).
const SNAPSHOT_SAVE_TIMEOUT_MS = 60_000;
export const PROVISION_ESTIMATE_MS = 1_000;
// why: making a seed is two cold boots, a power-off and a snapshot save; one machine took 195 to 243 s with nothing else running (#2403).
export const SEED_MAKE_ESTIMATE_MS = 240_000;
export const BOOT_SNAPSHOT = "simlock_boot";
const SOURCES_DIRECTORY = "sources";
const SEED_COPY_TIMEOUT_MS = 600_000;
const STALE_REASON_MAX_LENGTH = 300;
// why: the ceiling of one seed make: two boots plus avdmanager create and the steps between the boots, which are bounded at 600 s in all.
const SEED_MAKE_MIN_CEILING_MS = 900_000;
const SEED_MAKE_STEPS_MS = 600_000;
const SEED_POWER_OFF_TIMEOUT_MS = 60_000;
/** why: ADR 0107 §3: the cores a copy's whole tree may use over 30 s and still count as quiet, and how often the tree is read. */
const ANDROID_IDLE_CORES = 0.35;
const IDLE_POLL_MS = 2_000;
/** why: on Windows each read of the process table starts a PowerShell child, so it is read less often. */
const IDLE_POLL_WINDOWS_MS = 5_000;
/** why: ADR 0107 §3: how often JobScheduler's running jobs are read, and how long one read may take. */
const JOBS_POLL_MS = 5_000;
const JOBS_READ_TIMEOUT_MS = 10_000;
/** why: a device found after a restart has no process handle, so its exit is seen by listing adb's devices. */
const SAVE_EXIT_POLL_INTERVAL_MS = 1_000;
// why: adb shell sync and reboot -p have no limit of their own; a wedged adbd would hold the kind's lock.
const SEED_SHELL_TIMEOUT_MS = 60_000;

interface SeedRecord {
  readonly configHash: string;
  readonly folder: string;
  readonly sourceId: string;
}

/** why: a device carries no spec, so a saved source's model, API level, image tag and package come from its AVD's config: `hw.device.name` names the model and `image.sysdir.1` the image. */
function savedKindOf(config: string):
  | {
      readonly imageTag: string;
      readonly model: string;
      readonly osVersion: string;
      readonly packageName: string;
    }
  | undefined {
  const image = /^system-images\/android-([^/]+)\/([^/]+)\/([^/\s]+)\/?$/.exec(
    iniValues(config, /^image\.sysdir\.1$/)[0] ?? "",
  );
  const [, osVersion, imageTag, abi] = image ?? [];
  if (osVersion === undefined || imageTag === undefined || abi === undefined) return undefined;
  return {
    imageTag,
    model: iniValues(config, /^hw\.device\.name$/)[0] ?? "unknown",
    osVersion,
    packageName: systemImagePackage(osVersion, imageTag, abi),
  };
}

/** why: ADR 0120 §5: what a make does around its first boot: `trial` has the boot watched for the adapter its log names, `ready` runs once that boot is ready. */
interface FirstBoot {
  readonly trial?: AdapterTrial;
  readonly ready?: () => void;
}

interface SeedMakeRequest {
  readonly image: SystemImage;
  readonly packageName: string;
  readonly profile: DeviceProfile;
  readonly spec: VirtualSpec;
  readonly specKey: string;
  readonly signal: AbortSignal;
}

export interface SeedsOptions {
  readonly adb: string;
  readonly adbTools: AdbTools;
  readonly avdConfig: AvdConfig;
  readonly avdmanager: string;
  readonly bootTimeoutMs: number;
  readonly catalog: Catalog;
  readonly clock: Clock;
  readonly consolePorts: ConsolePorts;
  readonly database: SqliteDatabase;
  readonly deviceRoot: string;
  readonly deviceTable: DeviceTable;
  readonly emulator: Emulator;
  readonly filesystem: Filesystem;
  readonly hostGpu: HostGpu;
  readonly idGenerator: IdGenerator;
  readonly logger?: Logger | undefined;
  readonly ownership: Ownership;
  readonly platform?: NodeJS.Platform | undefined;
  readonly processRunner: ProcessRunner;
  readonly processTable?: ProcessTable | undefined;
  readonly systemImages: SystemImages;
}

/** why: the part of AndroidDriver (ADR 0063) that owns the sources table and the seeds being made, and makes and copies the seeds every virtual device starts from. */
export class Seeds {
  readonly #adb: string;
  readonly #adbTools: AdbTools;
  readonly #avdConfig: AvdConfig;
  readonly #avdmanager: string;
  readonly #makeCeilingMs: number;
  readonly #bootTimeoutMs: number;
  readonly #catalog: Catalog;
  readonly #clock: Clock;
  readonly #consolePorts: ConsolePorts;
  readonly #deviceRoot: string;
  readonly #deviceTable: DeviceTable;
  readonly #emulator: Emulator;
  readonly #filesystem: Filesystem;
  readonly #hostGpu: HostGpu;
  readonly #idGenerator: IdGenerator;
  readonly #logger: Logger | undefined;
  readonly #ownership: Ownership;
  readonly #idlePollMs: number;
  readonly #processRunner: ProcessRunner;
  readonly #processTable: ProcessTable | undefined;
  readonly #sources: AndroidSourceTable;
  readonly #turns = new SeedTurns();
  readonly #systemImages: SystemImages;
  /** why: the seeds this process is making; a `making` row not named here is a leftover of an earlier process. */
  readonly #making = new Set<string>();
  /** why: a make is cancelled by its maker's signal only while no caller without a signal waits for it; the count is per kind, taken before the lock is asked for. */
  readonly #unsignalled = new Map<string, number>();
  /** why: copies in flight each hold their full size here, so two copies cannot both see room that fits only one. */
  readonly #copySpace = new DiskSpaceGuard();

  constructor(options: SeedsOptions) {
    this.#adb = options.adb;
    this.#adbTools = options.adbTools;
    this.#avdConfig = options.avdConfig;
    this.#avdmanager = options.avdmanager;
    this.#makeCeilingMs = Math.max(
      SEED_MAKE_MIN_CEILING_MS,
      2 * options.bootTimeoutMs + SEED_MAKE_STEPS_MS,
    );
    this.#bootTimeoutMs = options.bootTimeoutMs;
    this.#catalog = options.catalog;
    this.#clock = options.clock;
    this.#consolePorts = options.consolePorts;
    this.#deviceRoot = options.deviceRoot;
    this.#deviceTable = options.deviceTable;
    this.#emulator = options.emulator;
    this.#filesystem = options.filesystem;
    this.#hostGpu = options.hostGpu;
    this.#idGenerator = options.idGenerator;
    this.#logger = options.logger;
    this.#ownership = options.ownership;
    this.#idlePollMs = options.platform === "win32" ? IDLE_POLL_WINDOWS_MS : IDLE_POLL_MS;
    this.#processRunner = options.processRunner;
    this.#processTable = options.processTable;
    this.#sources = new AndroidSourceTable(options.database);
    this.#systemImages = options.systemImages;
  }

  async listSources(): Promise<readonly DriverSource[]> {
    await this.#sweepLeftovers();
    const rows = this.#sources.readyRows();
    const orphans = await this.#orphanSources();
    if (rows.length === 0) return orphans;
    const [images, emulatorVersion] = await Promise.all([
      this.#systemImages.installedImages(),
      this.#installedEmulatorVersion(),
    ]);
    const listed: DriverSource[] = [];
    for (const row of rows) {
      const staleReason = await this.#staleReasonOf(row, images, emulatorVersion);
      this.#sources.setStaleReason(row.sourceId, staleReason);
      listed.push({
        id: row.sourceId,
        imageTag: row.imageTag,
        kind: row.kind,
        model: row.model,
        osVersion: row.osVersion,
        ...(row.kind === "seed" ? { leases: row.leaseCount, settled: row.settled } : {}),
        ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
        ...(staleReason === undefined ? {} : { staleReason }),
      });
    }
    return [...listed, ...orphans];
  }

  /**
   * why: A `making` row is a leftover when this process is not making it, or has been for longer
   * than any make takes; its emulator is stopped by its own path and its folder and row deleted.
   * A row this process is making is never touched. `onlyKind` limits the sweep to one kind.
   */
  async #sweepLeftovers(onlyKind?: string): Promise<void> {
    for (const row of this.#sources.makingRows()) {
      if (onlyKind !== undefined && row.specKey !== onlyKind) continue;
      const mine = this.#making.has(row.sourceId);
      // why: a settle, or the quick seed it retires, runs far longer than a make; within this process only its own end deletes it, and only a restart sweeps it.
      if (
        mine &&
        (row.settleOf !== undefined || this.#clock.now() - row.createdAt <= this.#makeCeilingMs)
      ) {
        continue;
      }
      await this.#removeSource(row.sourceId, row.folder, row.avdName);
    }
  }

  /** why: a sources folder no row names is a leftover of a crash; `doctor` reports it and only `--purge-orphans` deletes it. */
  async #orphanSources(): Promise<readonly DriverSource[]> {
    const named = new Set(this.#sources.allIds());
    return (await this.#sourceFolders())
      .filter((entry) => !named.has(entry))
      .map((entry) => ({
        id: entry,
        kind: "seed",
        model: "unknown",
        orphan: true,
        osVersion: "unknown",
      }));
  }

  async #sourceFolders(): Promise<readonly string[]> {
    try {
      return await this.#filesystem.readdir(join(this.#deviceRoot, SOURCES_DIRECTORY));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /** why: the emulator running a source's AVD is found by its path and stopped before the folder goes, so nothing is deleted under a live process. */
  async #removeSource(sourceId: string, folder: string, avdName: string): Promise<void> {
    await this.#turns.delete(sourceId, async () => {
      await this.#emulator.stopUnowned({
        avdHome: folder,
        avdName,
        configHash: "",
        port: 0,
        serial: "",
      });
      await this.#filesystem.rm(folder);
      this.#sources.remove(sourceId);
    });
  }

  /** why: a backend loaded for cleanup only (ADR 0102 §4) may have no emulator program, and its sources are then listed with the emulator's version unjudged, never failed. */
  async #installedEmulatorVersion(): Promise<string | undefined> {
    return await this.#emulator.version().catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
  }

  /**
   * why: A seed is stale when what it was made from no longer matches the machine: its system image
   * is gone or changed, the emulator is another version, or the launch settings its snapshot
   * depends on changed. Recomputed on each call, so a reason clears once things match again.
   */
  async #staleReasonOf(
    row: SourceRow,
    images: readonly SystemImage[],
    emulatorVersion: string | undefined,
  ): Promise<string | undefined> {
    const packageName = row.specKey.slice(row.specKey.indexOf("|") + 1);
    const image = images.find(
      (candidate) =>
        systemImagePackage(candidate.apiLevel, candidate.tag, candidate.abi) === packageName,
    );
    const revisionOf = (identity: string) => identity.slice(identity.lastIndexOf("@") + 1);
    let reason: string | undefined;
    if (image === undefined) {
      reason = `system image ${packageName} is not installed`;
    } else if (`${image.path}@${image.version}` !== row.imageIdentity) {
      reason = `system image ${packageName} changed from revision ${revisionOf(row.imageIdentity)} to ${image.version}`;
    } else if (emulatorVersion !== undefined && emulatorVersion !== row.emulatorVersion) {
      reason = `emulator changed from ${row.emulatorVersion} to ${emulatorVersion}`;
    } else if (!(await this.#graphicsAreCurrent(row))) {
      reason = "android.emulator launch settings changed";
    }
    return reason?.slice(0, STALE_REASON_MAX_LENGTH);
  }

  /** why: ADR 0120 §3: a seed is made again when its graphics differ from the wanted ones, a baseline only when no graphics fit its hash. */
  async #graphicsAreCurrent(row: SourceRow): Promise<boolean> {
    const graphics = await this.#graphicsOf(row);
    if (graphics === undefined) return false;
    if (row.kind === "baseline") return true;
    // why: ADR 0102 §4: with no emulator program the wanted graphics cannot be read, and the source is listed unjudged, as its emulator's version is.
    const wanted = await this.#hostGpu.wanted().catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return graphics;
      throw error;
    });
    return wanted !== undefined && sameGraphics(graphics, wanted);
  }

  async #graphicsOf(row: SourceRow): Promise<Graphics | undefined> {
    return await this.#avdConfig.graphicsOf(
      join(row.folder, `${row.avdName}.avd`),
      row.imageIdentity,
      row.kind,
      row.emulatorVersion,
      row.configHash,
    );
  }

  async #removeSeed(row: SourceRow): Promise<void> {
    await this.#turns.delete(row.sourceId, async () => {
      await this.#filesystem.rm(row.folder);
      this.#sources.remove(row.sourceId);
    });
  }

  /**
   * why: ADR 0061 §4: a baseline source is the device's disk after a clean power-off, copied into the
   * sources area and booted once cold to save the boot snapshot every copy starts from. The row is
   * written `making` before any folder exists, so a crash leaves a row that names the folder to clean.
   */
  async saveSource(
    device: VirtualDriverDevice,
  ): Promise<{ sourceId: string; sizeBytes?: number; imageTag?: string }> {
    const data = this.#adbTools.dataFor(device);
    return this.#deviceTable.withLock(this.#adbTools.avdFolder(data), async () => {
      const state = this.#deviceTable.get(data);
      const kind = await this.#kindOfDevice(data, state, device.deviceId);
      const sourceId = `baseline_${this.#idGenerator.generate()}`;
      const folder = join(this.#deviceRoot, SOURCES_DIRECTORY, sourceId);
      const emulatorVersion = await this.#emulator.version();
      this.#sources.insertMaking({
        avdName: SEED_AVD_NAME,
        createdAt: this.#clock.now(),
        emulatorVersion,
        folder,
        imageIdentity: kind.imageIdentity,
        imageTag: kind.imageTag,
        kind: "baseline",
        model: kind.model,
        osVersion: kind.osVersion,
        sourceId,
        specKey: `${kind.model}|${kind.packageName}`,
      });
      this.#making.add(sourceId);
      try {
        await this.#powerOffForSave(data, state, device.deviceId);
        await this.#copyAvd(
          kind.avdHome,
          folder,
          `copying Android device ${device.deviceId} to source ${sourceId} failed`,
          "copy an Android device into a baseline",
        );
        const avdFolder = join(folder, `${SEED_AVD_NAME}.avd`);
        await this.#avdConfig.applyCores(avdFolder);
        // why: ADR 0120 §3: with no answer yet the baseline keeps the graphics of the device it is saved from, and a device with no record has the ones its emulator started under.
        const graphics =
          (await this.#hostGpu.wanted()) ??
          (await readRecordedGraphics(this.#filesystem, this.#adbTools.avdFolder(data))) ??
          (await this.#hostGpu.launchGraphics());
        await this.#avdConfig.recordGraphics(avdFolder, graphics);
        await this.#snapshotSource(sourceId, {
          avdHome: folder,
          avdName: SEED_AVD_NAME,
          configHash: "",
          imageIdentity: kind.imageIdentity,
          port: 0,
          serial: "",
        });
        const configHash = await this.#avdConfig.currentConfigHash(
          avdFolder,
          kind.imageIdentity,
          "baseline",
          emulatorVersion,
          graphics,
        );
        const sizeBytes = await this.#filesystem.directorySize(avdFolder).catch(() => undefined);
        this.#sources.markReady(sourceId, configHash, sizeBytes);
        return {
          imageTag: kind.imageTag,
          sourceId,
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
        };
      } catch (error: unknown) {
        if (await this.#removeAfterFailure(folder)) this.#sources.remove(sourceId);
        throw error;
      } finally {
        this.#making.delete(sourceId);
      }
    });
  }

  /**
   * why: the source row's model, API level and image tag are read from the device's own AVD, since
   * a device carries no spec: `hw.device.name` names the model and `image.sysdir.1` the image.
   */
  async #kindOfDevice(data: AndroidDriverData, state: DeviceState, deviceId: string) {
    const imageIdentity = data.imageIdentity ?? state.imageIdentity;
    if (data.avdHome === undefined || imageIdentity === "") {
      throw new DriverCrashError(
        `Android device ${deviceId} cannot be saved: it has no copy folder or image`,
      );
    }
    const config = await this.#filesystem.readFile(
      join(this.#adbTools.avdFolder(data), "config.ini"),
    );
    const kind = savedKindOf(config);
    if (kind === undefined) {
      throw new DriverCrashError(
        `Android device ${deviceId} cannot be saved: its AVD names no system image`,
      );
    }
    return { ...kind, avdHome: data.avdHome, imageIdentity };
  }

  /**
   * why: a clean power-off keeps what the operator prepared, where a kill loses it (spike, 2026-11-02).
   * Ownership is proved first, since a device found after a restart may name another emulator's port
   * (#52); an emulator that stays up past the limit is sent `emu kill`, and the save goes on once it is
   * gone. One with no process handle that is still running after that is refused (#2358).
   */
  async #powerOffForSave(
    data: AndroidDriverData,
    state: DeviceState,
    deviceId: string,
  ): Promise<void> {
    if (!(await this.#ownership.serialIsOwn(data))) {
      throw new DriverCrashError(
        `Android device ${deviceId} cannot be saved: ${data.serial} is not its emulator`,
      );
    }
    const watched = state.handle === undefined ? await this.#emulatorPids(data) : undefined;
    for (const command of ["sync", "reboot -p"]) {
      await this.#adbTools.runOrThrow(
        this.#adb,
        ["-s", data.serial, "shell", ...command.split(" ")],
        {
          timeoutMs: SEED_SHELL_TIMEOUT_MS,
        },
      );
    }
    if (!(await this.#exitedWithin(data, state, SEED_POWER_OFF_TIMEOUT_MS, watched))) {
      if (!(await this.#ownership.serialIsOwn(data))) {
        throw new DriverCrashError(
          `Android device ${deviceId} did not power off and ${data.serial} is no longer its emulator`,
        );
      }
      await this.#processRunner.run(this.#adb, ["-s", data.serial, "emu", "kill"], {
        env: this.#adbTools.env(),
        timeoutMs: OWNERSHIP_PROBE_TIMEOUT_MS,
      });
      if (!(await this.#exitedWithin(data, state, SEED_POWER_OFF_TIMEOUT_MS, watched))) {
        // why: a pid read from a command line is never killed, so a device found after a restart is refused, not copied while its emulator runs.
        if (state.handle === undefined) {
          throw new DriverCrashError(
            `Android device ${deviceId} cannot be saved: its emulator is still running after ${data.serial} was told to stop`,
          );
        }
        await this.#killAndAwait(state.handle);
      }
    }
    state.handle = undefined;
    if (state.port !== undefined) this.#consolePorts.release(state.port);
    state.port = undefined;
  }

  /** why: a device found after a restart has no process handle, and adb drops its serial when the guest goes, before the emulator exits; its `qemu-system` pids are the proof the disk is free (#2358). A table that is not given leaves adb alone. */
  async #emulatorPids(data: AndroidDriverData): Promise<readonly number[] | undefined> {
    if (this.#processTable === undefined) return undefined;
    const processes = await this.#processTable.list().catch((error: unknown) => {
      throw new DriverCrashError(
        `Android device cannot be saved: the process table could not be read: ${errorMessage(error)}`,
      );
    });
    return emulatorPidsOnPort(processes, data.port);
  }

  /** why: with a process handle the exit is seen on it; without one `adb devices` is polled every second until the serial is gone and, when pids were recorded, until none of them is in the process table (a failed read counts as running). */
  async #exitedWithin(
    data: AndroidDriverData,
    state: DeviceState,
    timeoutMs: number,
    watched?: readonly number[],
  ): Promise<boolean> {
    if (state.handle !== undefined) return this.#emulator.waitForExit(state.handle, timeoutMs);
    const startedAt = this.#clock.now();
    while (true) {
      const attached = await this.#adbTools.runOrThrow(this.#adb, ["devices"], {
        timeoutMs: ADB_DEVICES_TIMEOUT_MS,
      });
      if (
        !attached.stdout.split(/\r?\n/).some((line) => line.startsWith(`${data.serial}\t`)) &&
        !(await this.#anyRunning(watched))
      ) {
        return true;
      }
      if (this.#clock.now() - startedAt >= timeoutMs) return false;
      await this.#adbTools.delay(SAVE_EXIT_POLL_INTERVAL_MS);
    }
  }

  async #anyRunning(watched: readonly number[] | undefined): Promise<boolean> {
    return anyRunning(this.#processTable, watched);
  }

  /**
   * why: ADR 0090 §3: under the kind's lock the quick seed is checked and a `making` row for its
   * settled copy is written; the lock is then let go, so a provision of the kind is served from the
   * quick seed at once. The copy is made in its own source folder, booted from `simlock_boot`, read
   * until its own processes are idle and saved again; under the lock once more the new row
   * becomes the kind's ready seed in one transaction, and the quick seed is deleted.
   */
  async settleSeed(
    processTable: ProcessTable,
    sourceId: string,
    options: { readonly signal: AbortSignal; readonly capAfterReadyMs?: number },
  ): Promise<DriverSettleResult> {
    const settleId = `seed_${this.#idGenerator.generate()}`;
    const folder = join(this.#deviceRoot, SOURCES_DIRECTORY, settleId);
    const quick = await this.#deviceTable.withLock(
      `seed:${this.#quickSeed(sourceId).specKey}`,
      async () => {
        const row = this.#quickSeed(sourceId);
        this.#sources.insertMaking({
          avdName: row.avdName,
          createdAt: this.#clock.now(),
          emulatorVersion: row.emulatorVersion,
          folder,
          imageIdentity: row.imageIdentity,
          imageTag: row.imageTag,
          kind: "seed",
          model: row.model,
          osVersion: row.osVersion,
          settleOf: row.sourceId,
          sourceId: settleId,
          specKey: row.specKey,
        });
        return row;
      },
    );
    this.#making.add(settleId);
    let swapped: {
      readonly reason: "idle" | "cap";
      readonly settledAfterMs: number;
      readonly sizeBytes: number | undefined;
    };
    try {
      await this.#turns.copy(quick.sourceId, () =>
        this.#copyAvd(
          quick.folder,
          folder,
          `copying Android seed ${sourceId} to ${settleId} failed`,
          "copy an Android seed for a settle",
        ),
      );
      const avdFolder = join(folder, `${SEED_AVD_NAME}.avd`);
      const graphics = (await this.#graphicsOf(quick)) ?? (await this.#hostGpu.launchGraphics());
      await this.#avdConfig.recordGraphics(avdFolder, graphics);
      const settled = await this.#settleCopy(processTable, settleId, quick, folder, options);
      const configHash = await this.#avdConfig.currentConfigHash(
        avdFolder,
        quick.imageIdentity,
        "seed",
        quick.emulatorVersion,
        graphics,
      );
      const sizeBytes = await this.#filesystem.directorySize(avdFolder).catch(() => undefined);
      await this.#deviceTable.withLock(`seed:${quick.specKey}`, async () => {
        this.#sources.promoteSettled(settleId, quick.sourceId, configHash, sizeBytes);
        // why: the retired quick seed's row is `making` until its folder is gone; named here, no sweep of this process deletes it first and waits for its copies.
        this.#making.add(quick.sourceId);
      });
      swapped = { ...settled, sizeBytes };
    } catch (error: unknown) {
      await this.#removeSource(settleId, folder, SEED_AVD_NAME);
      throw error;
    } finally {
      this.#making.delete(settleId);
    }
    try {
      await this.#removeSource(quick.sourceId, quick.folder, quick.avdName);
    } finally {
      this.#making.delete(quick.sourceId);
    }
    return {
      reason: swapped.reason,
      settledAfterMs: swapped.settledAfterMs,
      sourceId: settleId,
      ...(swapped.sizeBytes === undefined ? {} : { sizeBytes: swapped.sizeBytes }),
    };
  }

  #quickSeed(sourceId: string): SourceRow {
    const row = this.#sources.findRow(sourceId);
    if (row?.kind !== "seed" || row.state !== "ready" || row.settled) {
      throw new DriverCrashError(`Android keeps no ready quick seed ${sourceId}`);
    }
    return row;
  }

  /** why: the copy boots as a lease's copy does, never the seed itself; its own processes are read until they are idle, then `simlock_boot` is saved in it again and it is stopped. */
  async #settleCopy(
    processTable: ProcessTable,
    settleId: string,
    quick: SourceRow,
    folder: string,
    options: { readonly signal: AbortSignal; readonly capAfterReadyMs?: number },
  ): Promise<{ reason: "idle" | "cap"; settledAfterMs: number }> {
    const copy: AndroidDriverData = {
      avdHome: folder,
      avdName: SEED_AVD_NAME,
      configHash: "",
      imageIdentity: quick.imageIdentity,
      port: 0,
      serial: "",
    };
    const state = this.#coldState(copy);
    const booted = await this.#consolePorts.withReservedPort(copy, state);
    let listener: ProcessHandle | undefined;
    try {
      state.handle = await this.#emulator.start(booted, ["-snapshot", BOOT_SNAPSHOT], true);
      let exited = false;
      void state.handle.wait().then(() => {
        exited = true;
      });
      const readyAt = this.#clock.now();
      const network = this.#watchDefaultNetwork(booted);
      listener = network.listener;
      const reason = await this.#waitUntilIdle(
        processTable,
        booted.serial,
        state.handle.pid,
        readyAt,
        options,
        network.has,
        () => {
          if (exited) {
            throw new DriverCrashError(
              `Android seed ${settleId}: its emulator exited while the seed settled`,
            );
          }
        },
      );
      const settledAfterMs = this.#clock.now() - readyAt;
      await this.#saveBootSnapshot(settleId, booted);
      await this.#emulator.shutdown(booted, state.handle);
      state.handle = undefined;
      return { reason, settledAfterMs };
    } finally {
      listener?.kill("SIGKILL");
      state.handle?.kill("SIGKILL");
      if (state.port !== undefined) this.#consolePorts.release(state.port);
    }
  }

  /**
   * why: #1631: a snapshot saved before the guest has a default network restores offline. A one-shot
   * listener started at ready catches the log line ConnectivityService writes when it picks one
   * (`logcat -e` matches the message only, so the tag goes in the filter spec); one `dumpsys
   * connectivity` read backs it up, so a log text that changes in another image falls back to the cap.
   */
  #watchDefaultNetwork(booted: AndroidDriverData): {
    readonly has: () => Promise<boolean>;
    readonly listener: ProcessHandle;
  } {
    const listener = this.#processRunner.spawn(
      this.#adb,
      [
        "-s",
        booted.serial,
        "logcat",
        "-T",
        "1",
        "-m",
        "1",
        "-e",
        "CONNECTED broadcast.*isDefaultNetwork=true",
        "ConnectivityService:D",
        "*:S",
      ],
      { env: this.#adbTools.env() },
    );
    let fired = false;
    void listener.wait().then((result) => {
      fired = result.stdout.includes("isDefaultNetwork=true");
    });
    let dumpsysRead = false;
    return {
      has: async () => {
        if (fired) return true;
        if (dumpsysRead) return false;
        dumpsysRead = true;
        const dumpsys = await this.#processRunner
          .run(this.#adb, ["-s", booted.serial, "shell", "dumpsys", "connectivity"], {
            env: this.#adbTools.env(),
            timeoutMs: SEED_SHELL_TIMEOUT_MS,
          })
          .catch(() => undefined);
        return /Active default network: \d+/.test(dumpsys?.stdout ?? "");
      },
      listener,
    };
  }

  /**
   * why: ADR 0090 §3 and ADR 0107 §3: idle is judged from the copy itself, never host load: JobScheduler has run no
   * job for 30 s, and the tree rooted at the emulator process the driver spawned used under 0.35
   * cores over the last 30 s. The default network is asked for only once both hold.
   */
  async #waitUntilIdle(
    processTable: ProcessTable,
    serial: string,
    rootPid: number,
    readyAt: number,
    {
      signal,
      capAfterReadyMs,
    }: { readonly signal: AbortSignal; readonly capAfterReadyMs?: number },
    hasDefaultNetwork: () => Promise<boolean>,
    throwIfExited: () => void,
  ): Promise<"idle" | "cap"> {
    const watch = new IdleWatch({
      idleCores: ANDROID_IDLE_CORES,
      readyAt,
      ...(capAfterReadyMs === undefined ? {} : { capAfterReadyMs }),
      root: (processes) => processes.find((entry) => entry.pid === rootPid),
      signal: {
        everyMs: JOBS_POLL_MS,
        onUnread: (reason) =>
          this.#logger?.warn(`could not read a settling copy's running jobs: ${reason}`),
        read: () => this.#runningJob(serial),
        unreadIsWork: true,
      },
    });
    for (;;) {
      signal.throwIfAborted();
      throwIfExited();
      // why: a read that fails counts as no reading (the `ProcessTable` port), so the cap still ends the wait.
      const processes = await processTable.list().catch(() => undefined);
      if (processes !== undefined) watch.observe(processes, this.#clock.now());
      await watch.readSignal(this.#clock.now());
      const state = watch.state(this.#clock.now());
      if (state === "cap") return state;
      if (state === "idle" && (await hasDefaultNetwork())) {
        return state;
      }
      await this.#adbTools.delay(this.#idlePollMs);
    }
  }

  /**
   * why: ADR 0107 §3: reads the `Active jobs:` section of `dumpsys jobscheduler`, cut on the device
   * since the whole dump is large. Anything but its two known forms counts as a job running.
   */
  async #runningJob(serial: string): Promise<SignalReading> {
    const read = await this.#processRunner
      .run(
        this.#adb,
        ["-s", serial, "shell", "dumpsys", "jobscheduler", "|", "grep", "-A", "1", "Active.jobs:"],
        { env: this.#adbTools.env(), timeoutMs: JOBS_READ_TIMEOUT_MS },
      )
      .then(
        (result) => result,
        (error: unknown) => ({ unread: errorMessage(error) }),
      );
    if ("unread" in read) return read;
    if (read.code !== 0) return { unread: `exit ${String(read.code)}` };
    return activeJobs(read.stdout) ?? { unread: `no known form: ${read.stdout.slice(0, 200)}` };
  }

  /**
   * why: a copy is made in its seed's turn, with the seed's folder known to be there: a seed
   * deleted or swapped for a settled one while this call waited is not copied, and the kind's
   * current seed is found, or made, instead.
   */
  async #copyFreshSeed(
    spec: VirtualSpec,
    avdHome: string,
    signal: AbortSignal | undefined,
  ): Promise<{ image: SystemImage; seed: SeedRecord }> {
    for (;;) {
      const fresh = await this.#freshSeed(spec, signal);
      const copied = await this.#turns.copy(fresh.seed.sourceId, async () => {
        signal?.throwIfAborted();
        const row = this.#sources.findRow(fresh.seed.sourceId);
        if (row?.state !== "ready") return false;
        await this.#copySeed(fresh.seed, avdHome);
        await this.#carryGraphics(row, avdHome);
        this.#sources.addLease(fresh.seed.sourceId);
        return true;
      });
      if (copied) return fresh;
    }
  }

  /** why: a provision and `ensureSeed` find or make the kind's seed the same way: under the kind's lock, a stale one destroyed and made again. */
  async #freshSeed(
    spec: VirtualSpec,
    signal?: AbortSignal,
  ): Promise<{ image: SystemImage; seed: SeedRecord }> {
    const { image, packageName, profile, specKey } = await this.#seedKind(spec);
    if (signal === undefined) this.#unsignalled.set(specKey, this.#unsignalledCount(specKey) + 1);
    try {
      const seed = await this.#deviceTable.withLock(`seed:${specKey}`, async () => {
        signal?.throwIfAborted();
        return await this.#findOrMakeSeed({ image, packageName, profile, spec, specKey }, signal);
      });
      return { image, seed };
    } finally {
      if (signal === undefined) this.#unsignalled.set(specKey, this.#unsignalledCount(specKey) - 1);
    }
  }

  /** why: the image a spec resolves to and the key its seed is kept under, for a provision and for the question whether it would make one. */
  async #seedKind(spec: VirtualSpec) {
    const profile = await this.#catalog.profileFor(spec.model);
    const image = await this.#systemImages.requireImage(profile, spec.osVersion, spec.imageTag);
    const packageName = systemImagePackage(image.apiLevel, image.tag, image.abi);
    return { image, packageName, profile, specKey: `${spec.model}|${packageName}` };
  }

  /** why: ADR 0123: answers as `#findOrMakeSeed` would act, without its sweep, its removal of a stale seed or its make: a seed being made counts as none. */
  async needsSeedMake(spec: VirtualSpec): Promise<boolean> {
    this.#assertAndroidSpec(spec);
    const { specKey } = await this.#seedKind(spec);
    const ready = this.#sources.findReadySeed(specKey);
    if (ready === undefined) return true;
    const reason = await this.#staleReasonOf(
      ready,
      await this.#systemImages.installedImages(),
      await this.#emulator.version(),
    );
    return reason !== undefined;
  }

  #unsignalledCount(specKey: string): number {
    return this.#unsignalled.get(specKey) ?? 0;
  }

  async #findOrMakeSeed(
    request: {
      readonly image: SystemImage;
      readonly packageName: string;
      readonly profile: DeviceProfile;
      readonly spec: VirtualSpec;
      readonly specKey: string;
    },
    signal: AbortSignal | undefined,
  ): Promise<SeedRecord> {
    const { specKey } = request;
    await this.#sweepLeftovers(specKey);
    const ready = this.#sources.findReadySeed(specKey);
    if (ready !== undefined) {
      const reason = await this.#staleReasonOf(
        ready,
        await this.#systemImages.installedImages(),
        await this.#emulator.version(),
      );
      if (reason === undefined) return ready;
      await this.#removeSeed(ready);
    }
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = (): void => {
      if (this.#unsignalledCount(specKey) === 0) controller.abort(signal?.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.#makeSeed({ ...request, signal: controller.signal });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  /** why: ADR 0090 §4: an operator names a kind's seed; it is made as a provision makes it, and no copy is taken. */
  async ensureSeed(spec: VirtualSpec): Promise<{
    sourceId: string;
    settled: boolean;
    leases: number;
    sizeBytes?: number;
  }> {
    this.#assertAndroidSpec(spec);
    const { seed } = await this.#freshSeed(spec);
    const row = this.#sources.findRow(seed.sourceId);
    return {
      leases: row?.leaseCount ?? 0,
      settled: row?.settled ?? false,
      sourceId: seed.sourceId,
      ...(row?.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
    };
  }

  async destroySource(sourceId: string): Promise<void> {
    const row = this.#sources.findRow(sourceId);
    if (row !== undefined) {
      await this.#removeSource(row.sourceId, row.folder, row.avdName);
      return;
    }
    // why: safety rule 1 (ADR 0061 §1): a name no row holds is deleted only when it is a folder of the sources set.
    if (!(await this.#sourceFolders()).includes(sourceId)) {
      throw new DriverCrashError(`Android keeps no source ${sourceId}`);
    }
    await this.#removeSource(
      sourceId,
      join(this.#deviceRoot, SOURCES_DIRECTORY, sourceId),
      SEED_AVD_NAME,
    );
  }

  async provision(
    spec: VirtualSpec,
    options: { readonly source?: string; readonly signal?: AbortSignal } = {},
  ): Promise<DriverDevice> {
    this.#assertAndroidSpec(spec);
    if (options.source !== undefined) return await this.#provisionFromSource(options.source);
    // why: Cosmetic only, and worth saying so: the prefix is a label that names the device's
    // folder. Nothing reads it back as evidence of anything -- ownership comes from the root.
    const deviceId = `simlock_${this.#idGenerator.generate()}`;
    const avdHome = join(this.#deviceRoot, deviceId);
    const { image, seed } = await this.#copyFreshSeed(spec, avdHome, options.signal);
    const driverData: AndroidDriverData = {
      avdHome,
      avdName: SEED_AVD_NAME,
      configHash: seed.configHash,
      imageIdentity: `${image.path}@${image.version}`,
      port: 0,
      serial: "",
    };
    this.#deviceTable.set(driverData, {
      handle: undefined,
      imageIdentity: `${image.path}@${image.version}`,
      port: undefined,
    });

    return { address: "", deviceId, driverData };
  }

  /**
   * why: ADR 0061 §4: a lease naming a baseline starts from a copy of that baseline's source, which
   * holds the saved disk and its boot snapshot; the kind's seed is not touched, the spec was
   * already checked against the baseline by the coordinator, and a stale source is refused, never copied.
   */
  async #provisionFromSource(sourceId: string): Promise<DriverDevice> {
    const row = this.#sources.readyRows().find((candidate) => candidate.sourceId === sourceId);
    if (row === undefined) {
      throw new DriverCrashError(`Android keeps no ready source ${sourceId}`);
    }
    const reason = await this.#staleReasonOf(
      row,
      await this.#systemImages.installedImages(),
      await this.#emulator.version(),
    );
    if (reason !== undefined) throw new DriverCrashError(`source ${sourceId} is stale: ${reason}`);
    const deviceId = `simlock_${this.#idGenerator.generate()}`;
    const avdHome = join(this.#deviceRoot, deviceId);
    await this.#copyAvd(
      row.folder,
      avdHome,
      `copying Android source ${sourceId} to ${basename(avdHome)} failed`,
      "copy an Android baseline",
    );
    await this.#carryGraphics(row, avdHome);
    const driverData: AndroidDriverData = {
      avdHome,
      avdName: SEED_AVD_NAME,
      configHash: row.configHash,
      imageIdentity: row.imageIdentity,
      port: 0,
      serial: "",
    };
    this.#deviceTable.set(driverData, {
      handle: undefined,
      imageIdentity: row.imageIdentity,
      port: undefined,
    });
    return { address: "", deviceId, driverData };
  }

  async #normalizeSeedTarget(folder: string, apiLevel: string): Promise<void> {
    // why: SDK tools 12 can write target=android-0 for dotted APIs; the emulator gates HVF on this value (https://android.googlesource.com/platform/external/qemu/+/emu-master-dev/android-qemu2-glue/main.cpp#2677).
    const majorApiLevel = /^(\d+)\.\d+$/.exec(apiLevel)?.[1];
    if (majorApiLevel === undefined) {
      return;
    }
    const iniPath = join(folder, `${SEED_AVD_NAME}.ini`);
    const ini = await this.#filesystem.readFile(iniPath);
    await this.#filesystem.writeFileAtomic(
      iniPath,
      ini.replace(/^target=.*$/m, `target=android-${majorApiLevel}`),
    );
  }

  /**
   * why: A seed is the source every Android device of one kind is copied from: made once, booted
   * twice (the second boot starts from a disk that was powered off cleanly), saved as one boot
   * snapshot, and never booted again (ADR 0061 §1). A host GPU trial that refuses makes the seed
   * again under `auto` (ADR 0120 §5). Its row is written `making` before any folder exists, so a
   * crash leaves a row that names the folder to clean.
   */
  async #makeSeed(request: SeedMakeRequest): Promise<SeedRecord> {
    const wanted = await this.#hostGpu.wanted();
    if (wanted !== undefined) return await this.#makeSeedUnder(request, wanted);
    // why: ADR 0120 §5: with no answer yet, the seed's first boot is the trial, under `host`; a make whose trial says the GPU does not work is made again under `auto`, and "not usable" is recorded once that boot is ready.
    const { headless } = this.#hostGpu;
    const version = await this.#hostGpu.versionKey();
    let refused: HostGpuRefused;
    try {
      return await this.#makeSeedUnder(
        request,
        { headless, gpu: "host" },
        { trial: { onUsable: (adapter) => this.#hostGpu.record(version, true, adapter) } },
      );
    } catch (error: unknown) {
      if (!(error instanceof HostGpuRefused)) throw error;
      refused = error;
    }
    return await this.#makeSeedUnder(
      request,
      { headless, gpu: "auto" },
      { ready: () => this.#hostGpu.record(version, false, refused.reason, refused.output) },
    );
  }

  async #makeSeedUnder(
    request: SeedMakeRequest,
    graphics: Graphics,
    firstBoot?: FirstBoot,
  ): Promise<SeedRecord> {
    const { image, packageName, profile, signal, spec, specKey } = request;
    if (profile.kind === "library") {
      assertLibraryProfileWritable(profile);
    }
    const sourceId = `seed_${this.#idGenerator.generate()}`;
    const folder = join(this.#deviceRoot, SOURCES_DIRECTORY, sourceId);
    const avdFolder = join(folder, `${SEED_AVD_NAME}.avd`);
    const imageIdentity = `${image.path}@${image.version}`;
    const seedDeviceId =
      profile.kind === "builtin"
        ? profile.avdmanagerId
        : await this.#endingWithReason(signal, () => this.#catalog.defaultAvdmanagerDeviceId());
    // why: a device list that succeeded as the signal aborted must not start the next command.
    signal.throwIfAborted();
    const emulatorVersion = await this.#endingWithReason(signal, () => this.#emulator.version());
    this.#sources.insertMaking({
      avdName: SEED_AVD_NAME,
      createdAt: this.#clock.now(),
      emulatorVersion,
      folder,
      imageIdentity,
      imageTag: image.tag,
      kind: "seed",
      model: spec.model,
      osVersion: image.apiLevel,
      sourceId,
      specKey,
    });
    this.#making.add(sourceId);
    try {
      await this.#filesystem.mkdirp(folder, { mode: 0o700 });
      await this.#adbTools.runOrThrow(
        this.#avdmanager,
        ["create", "avd", "-n", SEED_AVD_NAME, "-k", packageName, "-d", seedDeviceId],
        {
          env: { ...this.#adbTools.env(), ANDROID_AVD_HOME: folder },
          signal,
          timeoutMs: AVDMANAGER_TIMEOUT_MS,
        },
      );
      await this.#normalizeSeedTarget(folder, image.apiLevel);
      if (profile.kind === "properties") {
        await this.#avdConfig.applyHardwareProperties(avdFolder, profile.hardwareProperties);
      }
      if (profile.kind === "library") {
        await this.#avdConfig.applyLibraryProfile(avdFolder, profile, image);
      }
      await this.#avdConfig.applyCores(avdFolder);
      await this.#avdConfig.recordGraphics(avdFolder, graphics);
      await this.#bootSeedTwice(
        sourceId,
        {
          avdHome: folder,
          avdName: SEED_AVD_NAME,
          configHash: "",
          imageIdentity,
          port: 0,
          serial: "",
        },
        signal,
        firstBoot,
      );
      signal.throwIfAborted();
      // why: taken after the boots, since the emulator normalizes the config.ini it boots from; a hash from before would read as a launch-settings change at once.
      const configHash = await this.#avdConfig.currentConfigHash(
        avdFolder,
        imageIdentity,
        "seed",
        emulatorVersion,
        graphics,
      );
      const sizeBytes = await this.#filesystem.directorySize(avdFolder).catch(() => undefined);
      this.#sources.markReady(sourceId, configHash, sizeBytes);
      return { configHash, folder, sourceId };
    } catch (error: unknown) {
      if (await this.#removeAfterFailure(folder)) this.#sources.remove(sourceId);
      // why: a make cancelled by its caller's signal ends with that signal's reason, whatever step the kill cut short.
      if (signal.aborted) throw signal.reason;
      this.#hostGpu.nameSetting(error, graphics);
      throw error;
    } finally {
      this.#making.delete(sourceId);
    }
  }

  /** why: a command that runs before the make's own cleanup ends with the signal's reason when the signal aborted while it ran, as every later step of the make does. */
  async #endingWithReason<T>(signal: AbortSignal, command: () => Promise<T>): Promise<T> {
    try {
      return await command();
    } catch (error: unknown) {
      throw signal.aborted ? signal.reason : error;
    }
  }

  async #bootSeedTwice(
    sourceId: string,
    seed: AndroidDriverData,
    signal: AbortSignal,
    firstBoot?: FirstBoot,
  ): Promise<void> {
    signal.throwIfAborted();
    const state = this.#coldState(seed);
    const booted = await this.#consolePorts.withReservedPort(seed, state, signal);
    // why: every wait on the emulator ends with its process, so the kill is what an abort does to the waits it cannot reach.
    const stop = (): void => state.handle?.kill("SIGKILL");
    signal.addEventListener("abort", stop, { once: true });
    try {
      state.handle = await this.#startSeedEmulator(
        sourceId,
        "first boot",
        booted,
        signal,
        firstBoot?.trial,
      );
      firstBoot?.ready?.();
      await this.#adbTools.runOrThrow(this.#adb, ["-s", booted.serial, "shell", "sync"], {
        signal,
        timeoutMs: SEED_SHELL_TIMEOUT_MS,
      });
      await this.#adbTools.runOrThrow(this.#adb, ["-s", booted.serial, "shell", "reboot", "-p"], {
        signal,
        timeoutMs: SEED_SHELL_TIMEOUT_MS,
      });
      await this.#awaitSeedPowerOff(sourceId, booted, state, signal);
      await this.#bootToSnapshot(sourceId, "second boot", booted, state, signal);
    } finally {
      signal.removeEventListener("abort", stop);
      await this.#killAndAwait(state.handle);
      if (state.port !== undefined) this.#consolePorts.release(state.port);
    }
  }

  /** why: the operation's own error is the one the caller must see; a folder that cannot be removed (on Windows a killed emulator's qemu child still holds its disks) stays, as its `making` row for the next sweep to clear. */
  async #removeAfterFailure(folder: string): Promise<boolean> {
    try {
      await this.#filesystem.rm(folder);
      return true;
    } catch (removal: unknown) {
      this.#logger?.warn("android folder was not removed after a failed operation", {
        error: String(removal),
        folder,
      });
      return false;
    }
  }

  /** why: on Windows the seed's folder cannot be removed while the emulator still holds its disks, so a kill is followed by the wait for the emulator to exit. */
  async #killAndAwait(handle: ProcessHandle | undefined): Promise<void> {
    if (handle === undefined) return;
    handle.kill("SIGKILL");
    await this.#emulator.waitForExit(handle, SIGKILL_REAP_TIMEOUT_MS);
  }

  /** why: a source that already powered off cleanly is booted once cold, its boot snapshot saved, and shut down; it is never booted again. */
  async #snapshotSource(sourceId: string, seed: AndroidDriverData): Promise<void> {
    const state = this.#coldState(seed);
    const booted = await this.#consolePorts.withReservedPort(seed, state);
    try {
      await this.#bootToSnapshot(sourceId, "snapshot boot", booted, state);
    } finally {
      await this.#killAndAwait(state.handle);
      if (state.port !== undefined) this.#consolePorts.release(state.port);
    }
  }

  #coldState(seed: AndroidDriverData): DeviceState {
    return { handle: undefined, imageIdentity: seed.imageIdentity ?? "", port: undefined };
  }

  /** why: every seed AVD is named `simlock`, so a boot timeout names the seed and the boot, which the emulator's own error cannot. */
  async #startSeedEmulator(
    sourceId: string,
    boot: string,
    booted: AndroidDriverData,
    signal?: AbortSignal,
    trial?: AdapterTrial,
  ): ReturnType<Emulator["start"]> {
    try {
      return await this.#emulator.start(booted, ["-no-snapshot-load"], false, signal, trial);
    } catch (error: unknown) {
      if (!(error instanceof BootTimeoutError)) throw error;
      throw new BootTimeoutError(
        sourceId,
        `the ${boot} ${error.reason ?? `did not finish within ${this.#bootTimeoutMs} ms`}`,
      );
    }
  }

  async #bootToSnapshot(
    sourceId: string,
    boot: string,
    booted: AndroidDriverData,
    state: DeviceState,
    signal?: AbortSignal,
  ): Promise<void> {
    state.handle = await this.#startSeedEmulator(sourceId, boot, booted, signal);
    await this.#saveBootSnapshot(sourceId, booted, signal);
    await this.#emulator.shutdown(booted, state.handle, signal);
    state.handle = undefined;
  }

  async #awaitSeedPowerOff(
    sourceId: string,
    seed: AndroidDriverData,
    state: DeviceState,
    signal: AbortSignal,
  ): Promise<void> {
    const running = state.handle;
    if (running === undefined) return;
    if (await this.#emulator.waitForExit(running, SEED_POWER_OFF_TIMEOUT_MS)) {
      state.handle = undefined;
      return;
    }
    // why: a stop that lands during or before the ownership probe must send no `emu kill`.
    signal.throwIfAborted();
    const own = await this.#ownership.serialIsOwn(seed);
    signal.throwIfAborted();
    if (own) {
      await this.#processRunner.run(this.#adb, ["-s", seed.serial, "emu", "kill"], {
        env: this.#adbTools.env(),
        timeoutMs: OWNERSHIP_PROBE_TIMEOUT_MS,
      });
    }
    running.kill("SIGKILL");
    await this.#emulator.waitForExit(running, SIGKILL_REAP_TIMEOUT_MS);
    state.handle = undefined;
    throw new DriverCrashError(
      `Android seed ${sourceId} did not power off within ${String(SEED_POWER_OFF_TIMEOUT_MS)}ms`,
    );
  }

  /** why: the boot snapshot is what every copy starts from, so a save that did not list is a failed make. */
  async #saveBootSnapshot(
    sourceId: string,
    seed: AndroidDriverData,
    signal?: AbortSignal,
  ): Promise<void> {
    let saved = false;
    try {
      await this.#adbTools.runOrThrow(
        this.#adb,
        ["-s", seed.serial, "emu", "avd", "snapshot", "save", BOOT_SNAPSHOT],
        { ...(signal === undefined ? {} : { signal }), timeoutMs: SNAPSHOT_SAVE_TIMEOUT_MS },
      );
      const snapshots = await this.#adbTools.runOrThrow(
        this.#adb,
        ["-s", seed.serial, "emu", "avd", "snapshot", "list"],
        { ...(signal === undefined ? {} : { signal }), timeoutMs: OWNERSHIP_PROBE_TIMEOUT_MS },
      );
      saved = snapshots.stdout.includes(BOOT_SNAPSHOT);
    } catch {
      saved = false;
    }
    if (!saved) {
      throw new DriverCrashError(
        `Android seed ${sourceId}: boot snapshot ${BOOT_SNAPSHOT} was not saved`,
      );
    }
  }

  /** why: a source made before the record has none for its copy to carry, and the copy boots under what its source has, not what is wanted now. */
  async #carryGraphics(row: SourceRow, avdHome: string): Promise<void> {
    const graphics = await this.#graphicsOf(row);
    if (graphics !== undefined) {
      await this.#avdConfig.recordGraphics(join(avdHome, `${SEED_AVD_NAME}.avd`), graphics);
    }
  }

  /** why: `to` of the filesystem port's copy must not exist, so the device's folder is made and the AVD copied into it. */
  async #copySeed(seed: SeedRecord, avdHome: string): Promise<void> {
    await this.#copyAvd(
      seed.folder,
      avdHome,
      `copying Android seed ${seed.sourceId} to ${basename(avdHome)} failed`,
      "copy an Android seed",
    );
  }

  async #copyAvd(fromHome: string, toHome: string, failure: string, action: string): Promise<void> {
    const avdFolder = join(fromHome, `${SEED_AVD_NAME}.avd`);
    // why: a clone (APFS, reflink) costs less than the folder's size, but the check cannot tell one from a full copy, so it asks for the whole size on every filesystem (#1750); a folder that cannot be measured reserves nothing.
    const release = await this.#copySpace.reserve(
      this.#filesystem,
      "android",
      await this.#filesystem.directorySize(avdFolder).catch(() => 0),
      this.#deviceRoot,
      action,
    );
    try {
      await this.#filesystem.mkdirp(toHome, { mode: 0o700 });
      await this.#filesystem.copyTree(avdFolder, join(toHome, `${SEED_AVD_NAME}.avd`), {
        timeoutMs: SEED_COPY_TIMEOUT_MS,
      });
    } catch (error: unknown) {
      await this.#removeAfterFailure(toHome);
      throw new DriverCrashError(`${failure}: ${errorMessage(error)}`);
    } finally {
      release();
    }
    const ini = await this.#filesystem.readFile(join(fromHome, `${SEED_AVD_NAME}.ini`));
    await this.#filesystem.writeFileAtomic(
      join(toHome, `${SEED_AVD_NAME}.ini`),
      ini.replace(/^path=.*$/m, `path=${join(toHome, `${SEED_AVD_NAME}.avd`)}`),
    );
  }

  /** why: read from the table with no process call: the estimate is asked often and the stale check is only worth a process at provision. */
  hasFreshSeed(spec: VirtualSpec): boolean {
    return this.#sources
      .readyRows()
      .some(
        (row) =>
          row.kind === "seed" &&
          row.model === spec.model &&
          row.osVersion === spec.osVersion &&
          (spec.imageTag === undefined || row.imageTag === spec.imageTag) &&
          row.staleReason === undefined,
      );
  }

  /**
   * why: A seed made from a removed image would be remade at the next provision anyway; destroying it
   * now frees its disk. A seed that cannot be destroyed stays: its stale reason says the image is
   * gone, so `doctor` lists it and `nuke` deletes it, and the removal itself still succeeds.
   */
  async destroySeedsOf(packageName: string): Promise<void> {
    for (const row of this.#sources.readyRows()) {
      if (row.kind !== "seed" || !row.specKey.endsWith(`|${packageName}`)) continue;
      try {
        await this.#removeSource(row.sourceId, row.folder, row.avdName);
      } catch {
        // why: left for doctor and nuke, see above.
      }
    }
  }

  #assertAndroidSpec(spec: VirtualSpec): void {
    if (spec.platform !== "android") {
      throw new Error(`Android driver cannot provision ${spec.platform} devices`);
    }
  }
}

/** why: under `Active jobs:` a running job is a `Slot #` line naming its job, and none is `N/A`; the only two forms seen (API 35, API 36.1). */
function activeJobs(stdout: string): "none" | "work" | undefined {
  const lines = stdout.split("\n").map((line) => line.trim());
  const header = lines.indexOf("Active jobs:");
  if (header === -1) return undefined;
  const first = lines.slice(header + 1).find((line) => line !== "" && line !== "--");
  if (first === "N/A") return "none";
  if (first !== undefined && /^Slot #\d+.*ID=/.test(first)) return "work";
  return undefined;
}
