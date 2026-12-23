import { join } from "node:path";
import {
  BootTimeoutError,
  type DriverDevice,
  type DriverSettleResult,
  type DriverSource,
  DriverCrashError,
  type VirtualDriverDevice,
} from "../../../../driver-api/index.js";
import { IdleWatch, type SignalReading } from "../../../idle-watch.js";
import { ensureOwnedRoot, type EnsureOwnedRootOptions } from "../../../device-root/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { IdGenerator } from "../../../../ports/ids/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import type { ProcessResult } from "../../../../ports/process/index.js";
import type { ProcessTable } from "../../../../ports/supervision/index.js";

import { SeedTurns } from "./seed-turns.js";
import { Simctl } from "./simctl.js";
import type { DeviceHubPreferences } from "./devicehub.js";
import { DeviceMarks } from "./marks.js";
import type { BootLine } from "./boot-line.js";
import type { SlimBoot } from "./slim-boot.js";
import type { SimulatorBoot } from "./simulator-boot.js";
import type { ResolvedIosSpec } from "./catalog.js";

import { UDID_PATTERN } from "../../device-set-leftovers.js";

import {
  IosSourceTable,
  type LanguageSettings,
  type ReadySeed,
  type SourceFile,
  type SourceRecord,
  type SourceRow,
} from "./source-data.js";

import { APP_DATABASE_FILE, appDatabaseFits, writeAppDatabaseChecksum } from "./app-database.js";
import { readRange, recordLineageFiles, swapCopyFiles } from "./lineage-files.js";

import { type SimctlCatalog } from "./simctl-parse.js";

import { type IosDriverData, iosDriverData } from "./simulator-data.js";

import type { SqliteDatabase, SqliteOpener } from "../../../../ports/storage/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";

/** why: ADR 0104 §3: the most clones of a copy's data tried before the fast copy is given up. */
const FAST_COPY_ATTEMPTS = 3;

/** why: the file the first boot's language step rewrites, and the key that step adds; its bytes hold the key once the step is saved. */
const LANGUAGE_SETTINGS_FILE = [
  "data",
  "Library",
  "Preferences",
  ".GlobalPreferences.plist",
] as const;
const LANGUAGE_POLL_MS = 250;
const LANGUAGE_WAIT_MS = 20_000;
const LANGUAGE_SETTINGS_KEY = "AppleLanguagesSchemaVersion";

/** why: ADR 0061 §1: a `making` row of this process older than this is a make that never ended. */
const STALE_MAKING_MS = 300_000;

/** why: ADR 0107 §2: the cores a copy's whole tree may use over 30 s and still count as quiet, and how often the tree is read. */
const IOS_IDLE_CORES = 0.15;
const IDLE_POLL_MS = 2_000;
/** why: ADR 0107 §2: how often the copy's running launchd jobs are listed, and how long one listing may take. */
const LAUNCHD_POLL_MS = 5_000;
const LAUNCHD_LIST_TIMEOUT_MS = 10_000;
/** why: every `launchctl list` runs as one of these jobs, so each reading would show a new label. */
const ONESHOT_LABEL = "xpc.launchd.oneshot.";

type QuickSeed = SourceRow & {
  readonly lineage: readonly string[];
  readonly udid: string;
};

interface SavedSettle {
  readonly copy: string;
  readonly reason: "idle" | "cap";
  readonly settledAfterMs: number;
  readonly sizeBytes: number | undefined;
}

interface SeedsOptions {
  readonly boot: SimulatorBoot;
  readonly bootLine: BootLine;
  readonly clock: Clock;
  readonly cleanupOnly: boolean;
  /** why: the `create` and the clone of its data wait as long as `simctl clone` does (`ios.simulator.createTimeoutMs`). */
  readonly createTimeoutMs: number;
  readonly slimBoot: SlimBoot;
  readonly database: SqliteDatabase;
  readonly deviceHub: DeviceHubPreferences;
  readonly deviceRoot: string;
  readonly filesystem: Filesystem;
  readonly fullBootTimeoutMs: number;
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly logger: Logger | undefined;
  readonly logsRoot: string | undefined;
  readonly marks: DeviceMarks;
  readonly rootOptions: EnsureOwnedRootOptions | undefined;
  readonly seedTurns: SeedTurns;
  readonly simctl: Simctl;
  readonly sourcesSet: string;
  readonly sqliteOpener: SqliteOpener | undefined;
}

/** why: the part of SimctlBackend (ADR 0063) that makes, keeps and deletes the seeds every provision copies (ADR 0061), and lists them as sources. */
export class Seeds {
  readonly #boot: SimulatorBoot;
  readonly #bootLine: BootLine;
  readonly #clock: Clock;
  readonly #createTimeoutMs: number;
  readonly #slimBoot: SlimBoot;
  readonly #deviceHub: DeviceHubPreferences;
  readonly #deviceRoot: string;
  readonly #filesystem: Filesystem;
  readonly #fullBootTimeoutMs: number;
  readonly #idGenerator: IdGenerator;
  readonly #instanceId: string;
  readonly #logger: Logger | undefined;
  readonly #logsRoot: string | undefined;
  readonly #marks: DeviceMarks;
  readonly #ownsDeviceSet: boolean;
  readonly #rootOptions: EnsureOwnedRootOptions | undefined;
  readonly #cleanupOnly: boolean;
  readonly #notKept = new Set<string>();
  readonly #seedMakes = new Map<string, Promise<ReadySeed>>();
  readonly #seedTurns: SeedTurns;
  readonly #simctl: Simctl;
  readonly #sources: IosSourceTable;
  readonly #sourcesSet: string;
  readonly #sqliteOpener: SqliteOpener | undefined;
  #fastCopy = true;
  #sourceMaker: string | undefined;
  #swept = false;

  constructor(options: SeedsOptions) {
    this.#boot = options.boot;
    this.#bootLine = options.bootLine;
    this.#clock = options.clock;
    this.#createTimeoutMs = options.createTimeoutMs;
    this.#slimBoot = options.slimBoot;
    this.#deviceHub = options.deviceHub;
    this.#deviceRoot = options.deviceRoot;
    this.#filesystem = options.filesystem;
    this.#fullBootTimeoutMs = options.fullBootTimeoutMs;
    this.#idGenerator = options.idGenerator;
    this.#instanceId = options.instanceId;
    this.#logger = options.logger;
    this.#logsRoot = options.logsRoot;
    this.#marks = options.marks;
    this.#rootOptions = options.rootOptions;
    this.#ownsDeviceSet = options.rootOptions !== undefined;
    this.#cleanupOnly = options.cleanupOnly;
    this.#seedTurns = options.seedTurns;
    this.#simctl = options.simctl;
    this.#sources = new IosSourceTable(options.database);
    this.#sourcesSet = options.sourcesSet;
    this.#sqliteOpener = options.sqliteOpener;
  }

  async listSources(): Promise<readonly DriverSource[]> {
    if (!this.#cleanupOnly && !this.#swept) {
      this.#swept = true;
      await this.cleanupInterruptedSources();
    }
    const rows = this.#sources.readyRows();
    const orphans = await this.#orphanSources();
    if (rows.length === 0) return orphans;
    const catalog = await this.#simctl.loadCatalog();
    const folders = new Set(await this.#sourceFolders());
    return [
      ...rows.map((row) => {
        const staleReason = sourceStaleReason(row, catalog, folders);
        return {
          id: row.sourceId,
          kind: row.kind,
          model: row.model,
          osVersion: row.osVersion,
          ...(row.kind === "seed" ? { leases: row.leaseCount, settled: row.settled } : {}),
          ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
          ...(staleReason === undefined ? {} : { staleReason }),
        };
      }),
      ...orphans,
    ];
  }

  /** why: a throwaway a `making` row names is the driver's own leftover, deleted through that row (ADR 0001 §6), so it is no leased device and no orphan. */
  makingThrowaways(): ReadonlySet<string> {
    return new Set(this.#sources.makingThrowaways());
  }

  async saveSource(device: VirtualDriverDevice): Promise<{ sourceId: string; sizeBytes?: number }> {
    const data = iosDriverData(device);
    const catalog = await this.#simctl.loadCatalog();
    const runtime = catalog.runtimes.find((entry) => entry.identifier === data.runtimeId);
    const deviceType = catalog.deviceTypes.find((entry) => entry.identifier === data.deviceTypeId);
    if (runtime === undefined || deviceType === undefined) {
      throw new DriverCrashError(
        `device ${data.udid} was made with a runtime or device type that is gone`,
      );
    }
    const sourceId = this.#idGenerator.generate();
    this.#sources.insertMaking({
      createdAt: this.#clock.now(),
      deviceTypeId: data.deviceTypeId,
      kind: "baseline",
      maker: this.#maker(),
      model: deviceType.name,
      osVersion: runtime.version,
      runtimeBuild: runtime.build,
      runtimeId: data.runtimeId,
      setPath: this.#sourcesSet,
      sourceId,
      specKey: `baseline-${sourceId}`,
    });
    let cloneUdid: string | undefined;
    try {
      await this.#ensureSourcesSet();
      await this.#simctl.shutdown(data.udid);
      const cloned = await this.#simctl.createSimulator(
        ["clone", data.udid, `simlock-baseline-${sourceId}`, this.#sourcesSet],
        { destination: this.#sourcesSet },
      );
      cloneUdid = cloned.stdout.trim();
      if (cloneUdid === "") throw new DriverCrashError("simctl clone returned no device UDID");
      this.#sources.setUdid(sourceId, cloneUdid);
      await this.#slimBoot.copyOverrides(data.udid, cloneUdid);
      const record = await this.#baselineRecord(data, cloneUdid);
      const sizeBytes = await this.#sizeOf(cloneUdid);
      this.#sources.markReady(sourceId, sizeBytes, record);
      // why: ADR 0076: the lease is destroyed next, and `simctl delete` leaves its log folder behind for the baseline's copies to inherit.
      await this.deleteLogFolder(data.udid);
      return { sourceId, ...(sizeBytes === undefined ? {} : { sizeBytes }) };
    } catch (error: unknown) {
      const clone = cloneUdid;
      if (clone !== undefined && clone !== "") {
        await this.#cleanUp(clone, "baseline save", () => this.#deleteSeedSimulator(clone));
      }
      this.#sources.deleteRow(sourceId);
      throw error;
    }
  }

  /** why: ADR 0076 §2: the baseline's lineage is its lease's UDID and the lineage the lease was copied with; a lease made before lineages were kept has none, so the baseline is never copied. */
  async #baselineRecord(data: IosDriverData, cloneUdid: string): Promise<SourceRecord> {
    const lineage =
      data.lineage === undefined ? undefined : [data.udid.toUpperCase(), ...data.lineage];
    const files = lineage === undefined ? [] : await this.#recordFiles(cloneUdid, lineage);
    return { files, lineage, savedWithoutLineage: lineage === undefined };
  }

  /**
   * why: ADR 0090 §3: the quick seed is copied as a provision copies it, the copy boots (never the
   * seed) and is read until its own processes are idle, then it is saved as the kind's seed through
   * a baseline save's steps, with the lineage `[copy, ...seed lineage]`.
   */
  async settleSeed(
    processTable: ProcessTable,
    sourceId: string,
    options: { readonly signal: AbortSignal },
  ): Promise<DriverSettleResult> {
    const quick = this.#readyQuickSeed(sourceId);
    const settleId = this.#idGenerator.generate();
    this.#sources.insertMaking({
      createdAt: this.#clock.now(),
      deviceTypeId: quick.deviceTypeId,
      kind: "seed",
      maker: this.#maker(),
      model: quick.model,
      osVersion: quick.osVersion,
      runtimeBuild: quick.runtimeBuild,
      runtimeId: quick.runtimeId,
      settleOf: quick.sourceId,
      setPath: this.#sourcesSet,
      sourceId: settleId,
      specKey: kindKey(quick.deviceTypeId, quick.runtimeId),
    });
    const made: { copy?: string; settledUdid?: string } = {};
    let saved: SavedSettle;
    try {
      saved = await this.#saveSettled(processTable, quick, settleId, options.signal, made);
    } catch (error: unknown) {
      await this.#giveBackSettle(made, settleId);
      throw error;
    }
    await this.#retireQuick(quick, saved.copy);
    return {
      reason: saved.reason,
      settledAfterMs: saved.settledAfterMs,
      sourceId: settleId,
      ...(saved.sizeBytes === undefined ? {} : { sizeBytes: saved.sizeBytes }),
    };
  }

  /** why: a settle that ends early gives back what it made and keeps the quick seed as the kind's seed; a simulator it cannot delete keeps its row, which names it for the next start's sweep. */
  async #giveBackSettle(made: { copy?: string; settledUdid?: string }, settleId: string) {
    const { copy, settledUdid } = made;
    const settledGone =
      settledUdid === undefined ||
      (await this.#tryDelete(() => this.#deleteSeedSimulator(settledUdid)));
    const copyGone =
      copy === undefined || (await this.#tryDelete(() => this.#deleteThrowaway(copy, true)));
    if (settledGone && copyGone) this.#sources.deleteRow(settleId);
  }

  /** why: the swap committed, so the new seed is answered whatever the deletes do; the retired row names the quick seed and the copy, and stays until both are gone. */
  async #retireQuick(quick: QuickSeed, copy: string): Promise<void> {
    const quickGone = await this.#tryDelete(() => this.#deleteSeedInTurn(quick.udid));
    const copyGone = await this.#tryDelete(() => this.#deleteThrowaway(copy, false));
    if (quickGone && copyGone) this.#sources.deleteRow(quick.sourceId);
  }

  async #tryDelete(remove: () => Promise<void>): Promise<boolean> {
    try {
      await remove();
      return true;
    } catch (error: unknown) {
      this.#logger?.warn(`could not delete a settle's simulator: ${errorMessage(error)}`);
      return false;
    }
  }

  /** why: a seed with no lineage is stale and never copied, so it is remade, never settled. */
  #readyQuickSeed(sourceId: string): QuickSeed {
    const quick = this.#sources.findRow(sourceId);
    if (
      quick?.kind !== "seed" ||
      quick.state !== "ready" ||
      quick.settled ||
      quick.udid === undefined ||
      quick.lineage === undefined
    ) {
      throw new DriverCrashError(`iOS keeps no ready quick seed ${sourceId}`);
    }
    return { ...quick, lineage: quick.lineage, udid: quick.udid };
  }

  async #saveSettled(
    processTable: ProcessTable,
    quick: QuickSeed,
    settleId: string,
    signal: AbortSignal,
    made: { copy?: string; settledUdid?: string },
  ): Promise<SavedSettle> {
    const copy = await this.#cloneCopy(quick, `simlock-${settleId}`, (udid) => {
      made.copy = udid;
      this.#sources.setThrowaway(settleId, udid);
    });
    // why: ADR 0048: in Xcode's set a booted simulator keeps the clipboard sync it booted with, as a throwaway's does.
    if (!this.#ownsDeviceSet) await this.#deviceHub.disablePasteboardSync(copy);
    await this.#bootLine.take(copy, () =>
      this.#boot.bootAndWait(copy, settleId, this.#fullBootTimeoutMs),
    );
    const readyAt = this.#clock.now();
    const reason = await this.#waitUntilIdle(processTable, copy, readyAt, signal);
    const settledAfterMs = this.#clock.now() - readyAt;
    await this.#simctl.shutdown(copy);
    const cloned = await this.#simctl.createSimulator(
      ["clone", copy, `simlock-seed-${settleId}`, this.#sourcesSet],
      { destination: this.#sourcesSet },
    );
    const settledUdid = cloned.stdout.trim();
    made.settledUdid = settledUdid;
    this.#sources.setUdid(settleId, settledUdid);
    const lineage = [copy.toUpperCase(), ...quick.lineage];
    const files = await this.#recordFiles(settledUdid, lineage);
    const sizeBytes = await this.#sizeOf(settledUdid);
    this.#sources.promoteSettled(settleId, quick.sourceId, sizeBytes, { files, lineage });
    return { copy, reason, settledAfterMs, sizeBytes };
  }

  /** why: ADR 0090 §4: an operator names a kind's seed; it is made as a provision makes it, and no copy is cloned. */
  async ensureSeed(resolved: ResolvedIosSpec): Promise<{
    sourceId: string;
    settled: boolean;
    leases: number;
    sizeBytes?: number;
  }> {
    const seed = await this.#seedFor(resolved);
    const row = this.#sources.findRow(seed.sourceId);
    return {
      leases: row?.leaseCount ?? 0,
      settled: row?.settled ?? false,
      sourceId: seed.sourceId,
      ...(row?.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
    };
  }

  /**
   * why: ADR 0090 §3 and ADR 0107 §2: idle is judged from the copy itself, never host load: its launchd has started
   * no job it had not run before for 30 s, and its process tree (rooted at the `launchd_sim` whose
   * command line names the copy's folder) used under 0.15 cores over the last 30 s.
   */
  async #waitUntilIdle(
    processTable: ProcessTable,
    copy: string,
    readyAt: number,
    signal: AbortSignal,
  ): Promise<"idle" | "cap"> {
    const folder = `${join(this.#deviceRoot, copy)}/`;
    const labels = new Set<string>();
    const watch = new IdleWatch({
      idleCores: IOS_IDLE_CORES,
      readyAt,
      root: (processes) =>
        processes.find(
          (entry) => entry.command.includes("launchd_sim") && entry.command.includes(folder),
        ),
      signal: {
        everyMs: LAUNCHD_POLL_MS,
        onUnread: (reason) =>
          this.#logger?.warn(`could not list a settling copy's launchd jobs: ${reason}`),
        read: () => this.#newJobs(copy, labels),
        unreadIsWork: false,
      },
    });
    for (;;) {
      signal.throwIfAborted();
      // why: a read that fails counts as no reading (the `ProcessTable` port), so the cap still ends the wait.
      const processes = await processTable.list().catch(() => undefined);
      if (processes !== undefined) watch.observe(processes, this.#clock.now());
      await watch.readSignal(this.#clock.now());
      const state = watch.state(this.#clock.now());
      if (state !== "busy") return state;
      await new Promise<void>((resolve) => {
        this.#clock.setTimer(IDLE_POLL_MS, resolve);
      });
    }
  }

  /** why: work is a running job whose label no listing before named; `labels` keeps every label seen. */
  async #newJobs(copy: string, labels: Set<string>): Promise<SignalReading> {
    const running = await this.#runningJobs(copy);
    if (typeof running === "string") return { unread: running };
    const before = labels.size;
    for (const label of running) labels.add(label);
    return labels.size > before ? "work" : "none";
  }

  /** why: the labels of the copy's running launchd jobs, or why they could not be read. */
  async #runningJobs(copy: string): Promise<readonly string[] | string> {
    try {
      const outcome = await this.#simctl.invoke(
        ["spawn", copy, "launchctl", "list"],
        LAUNCHD_LIST_TIMEOUT_MS,
      );
      if (outcome.kind === "timed-out") return `timed out after ${LAUNCHD_LIST_TIMEOUT_MS}ms`;
      if (outcome.result.code !== 0) {
        return `exit ${String(outcome.result.code)}: ${outcome.result.stderr.trim().slice(0, 200)}`;
      }
      const labels = runningLaunchdLabels(outcome.result.stdout);
      // why: a booted simulator always runs jobs, so a listing that names none was not understood; counting it as quiet would drop this half of the rule in silence.
      return labels.length === 0 ? "no running job listed" : labels;
    } catch (error: unknown) {
      return errorMessage(error);
    }
  }

  async destroySource(sourceId: string): Promise<void> {
    const row = this.#sources.findRow(sourceId);
    if (row === undefined) {
      // why: safety rule 1 (ADR 0061 §1): a UDID no row names is deleted only when it is a simulator folder of the sources set.
      const orphan = await this.#isOrphanSource(sourceId);
      // why: a nuke stopped after this row went but before the baseline's did asks again; with no row and no folder there is nothing left to delete, and an error would keep the baseline for good.
      if (this.#cleanupOnly && !orphan) return;
      if (this.#cleanupOnly || !orphan) {
        throw new DriverCrashError(`iOS keeps no source ${sourceId}`);
      }
      await this.#deleteSeedInTurn(sourceId);
      return;
    }
    if (this.#cleanupOnly) {
      await this.#deleteRecordedSource(row);
      return;
    }
    if (row.udid !== undefined) {
      await this.#deleteSeedInTurn(row.udid);
    }
    this.#sources.deleteRow(sourceId);
  }

  async provision(
    resolved: ResolvedIosSpec,
    options?: { readonly source?: string },
  ): Promise<DriverDevice> {
    const seed =
      options?.source === undefined
        ? await this.#seedFor(resolved)
        : await this.#namedSource(options.source);
    // why: Cosmetic, and deliberately so: what proves this device is Simlock's is that it
    // lives in the device set every call below is scoped to, never what it is called
    // (safety rule 8). The name exists because it is what a human reads in `simctl list`
    // and in the simulator's window title.
    const name = `simlock-${this.#idGenerator.generate()}`;
    const udid = await this.#cloneCopy(seed, name);
    if (options?.source === undefined) this.#sources.addLease(seed.sourceId);
    await this.#slimBoot.copyOverrides(seed.udid, udid);

    return {
      address: udid,
      deviceId: udid,
      driverData: {
        deviceTypeId: resolved.deviceType.identifier,
        name,
        runtimeId: resolved.runtime.identifier,
        udid,
        ...(seed.lineage === undefined ? {} : { lineage: seed.lineage }),
      } satisfies IosDriverData,
    };
  }

  /** why: a provision and a settle copy a seed the same way: in the seed's turn, marked, its app database kept or dropped and its lineage swapped to its own UDID before its first boot. */
  async #cloneCopy(
    seed: ReadySeed,
    name: string,
    onCloned?: (udid: string) => void,
  ): Promise<string> {
    const began = this.#clock.now();
    const cloned = await this.#seedTurns.take(seed.udid, async () => ({
      result: await this.#copyOf(seed, name),
      // why: the seed's deletion drops its file rows once the turn ends, so a copy reads them before leaving it.
      files: seed.lineage === undefined ? [] : this.#sources.filesOf(seed.sourceId),
    }));
    const udid = cloned.result.stdout.trim();

    if (udid === "") {
      throw new DriverCrashError("simctl clone returned no device UDID");
    }
    this.#logger?.debug(
      `copied ${udid} in ${this.#clock.now() - began} ms by ${cloned.result.how}`,
    );
    onCloned?.(udid);

    try {
      await this.#marks.writeMark(udid);
      const kept = await this.#keepAppDatabases(seed.sourceId, udid, cloned.files);
      if (seed.lineage !== undefined) await this.#swapLineage(cloned.files, seed.lineage, udid);
      for (const path of kept) await writeAppDatabaseChecksum(this.#filesystem, path);
    } catch (error: unknown) {
      // why: a clone whose mark or database drop failed is not a device Simlock hands out, and
      // in Xcode's set an unmarked one would never be listed, reclaimed or deleted again.
      await this.#cleanUp(udid, "provision", () => this.#deleteIn(udid, undefined));
      throw error;
    }
    return udid;
  }

  /** why: ADR 0104 §3: a copy is `simctl create` and one clone of the source's `data`; once that fails the daemon copies with `simctl clone` until it restarts. */
  async #copyOf(
    seed: ReadySeed,
    name: string,
  ): Promise<ProcessResult & { readonly how: "fast copy" | "simctl clone" }> {
    if (this.#fastCopy) {
      const created = await this.#simctl.createSimulator(
        ["create", name, seed.deviceTypeId, seed.runtimeId],
        { seedUdid: seed.udid },
      );
      const printed = created.stdout.trim();
      // why: safety: the printed value is joined onto the device root and its `data` folder is removed, so one that is not a UDID is refused first.
      if (!UDID_PATTERN.test(printed)) {
        throw new DriverCrashError("simctl create returned no device UDID");
      }
      try {
        await this.#cloneData(seed, printed);
        return { ...created, how: "fast copy" };
      } catch (error: unknown) {
        this.#fastCopy = false;
        this.#logger?.warn(
          `fast copy failed (${errorMessage(error)}); copying with simctl clone until the daemon restarts`,
        );
        await this.#cleanUp(printed, "provision", () => this.#deleteIn(printed, undefined));
      }
    }
    const cloned = await this.#simctl.createSimulator(
      ["clone", seed.udid, name, this.#deviceRoot],
      { seedUdid: seed.udid, source: this.#sourcesSet },
    );
    return { ...cloned, how: "simctl clone" };
  }

  /** why: ADR 0104 §3: the new simulator's `data` folder is replaced by one clone of the source's; CoreSimulator can make that folder a moment after `create` returns and refuse the clone, so a refusal is tried again while the folder is there. */
  async #cloneData(seed: ReadySeed, udid: string): Promise<void> {
    const target = join(this.#deviceRoot, udid, "data");
    for (let attempt = 1; ; attempt += 1) {
      await this.#filesystem.rm(target);
      try {
        await this.#filesystem.cloneTree(join(this.#sourcesSet, seed.udid, "data"), target, {
          timeoutMs: this.#createTimeoutMs,
        });
        return;
      } catch (error: unknown) {
        if (attempt === FAST_COPY_ATTEMPTS || !(await this.#filesystem.exists(target))) throw error;
      }
    }
  }

  /** why: a simulator in the sources set that no row names is a leftover of a crash; `doctor` reports it and only `--purge-orphans` deletes it. */
  async #orphanSources(): Promise<readonly DriverSource[]> {
    const named = new Set(this.#sources.allUdids());
    return (await this.#sourceFolders())
      .filter((udid) => !named.has(udid))
      .map((udid) => ({
        id: udid,
        kind: "seed",
        model: "unknown",
        orphan: true,
        osVersion: "unknown",
      }));
  }

  async #isOrphanSource(udid: string): Promise<boolean> {
    return (await this.#sourceFolders()).includes(udid) && !this.#sources.allUdids().includes(udid);
  }

  async #sourceFolders(): Promise<readonly string[]> {
    try {
      return (await this.#filesystem.readdir(this.#sourcesSet)).filter((entry) =>
        UDID_PATTERN.test(entry),
      );
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /** why: a seed deleted by hand leaves a ready row whose simulator is not in the sources set. */
  async #folderGone(udid: string): Promise<boolean> {
    return !(await this.#sourceFolders()).includes(udid);
  }

  async #namedSource(sourceId: string): Promise<ReadySeed> {
    const row = this.#sources.findRow(sourceId);
    if (row?.state !== "ready" || row.udid === undefined) {
      throw new DriverCrashError(`iOS keeps no ready source ${sourceId}`);
    }
    const reason = sourceStaleReason(
      row,
      await this.#simctl.loadCatalog(),
      new Set(await this.#sourceFolders()),
    );
    if (reason !== undefined) throw new DriverCrashError(`source ${sourceId} is stale: ${reason}`);
    return {
      deviceTypeId: row.deviceTypeId,
      keepsDatabase: row.keepsDatabase,
      languageSettings: row.languageSettings,
      lineage: row.lineage,
      runtimeBuild: row.runtimeBuild,
      runtimeId: row.runtimeId,
      settled: row.settled,
      sourceId: row.sourceId,
      udid: row.udid,
    };
  }

  /** why: ADR 0123: answers as `#findOrMakeSeed` would act, reading only: it deletes no row or simulator and makes nothing, and a seed being made counts as none. */
  async needsSeedMake(resolved: ResolvedIosSpec): Promise<boolean> {
    const seed = this.#sources.findReadySeed(seedSpecKey(resolved));
    if (seed === undefined || (await this.#folderGone(seed.udid))) return true;
    return seedIsStale(seed, resolved);
  }

  /** why: two provisions of one kind at once make one seed, the second waiting for the first's make. */
  #seedFor(resolved: ResolvedIosSpec): Promise<ReadySeed> {
    const specKey = seedSpecKey(resolved);
    const running = this.#seedMakes.get(specKey);
    if (running !== undefined) return running;
    const made = this.#findOrMakeSeed(resolved, specKey).finally(() => {
      this.#seedMakes.delete(specKey);
    });
    this.#seedMakes.set(specKey, made);
    return made;
  }

  async #deleteSeedInTurn(udid: string): Promise<void> {
    await this.#seedTurns.takeToDelete(udid, () => this.#deleteSeedSimulator(udid));
  }

  async #findOrMakeSeed(resolved: ResolvedIosSpec, specKey: string): Promise<ReadySeed> {
    const seed = this.#sources.findReadySeed(specKey);
    let replacesGaveUp = false;
    if (seed !== undefined && !(await this.#folderGone(seed.udid))) {
      if (!seedIsStale(seed, resolved)) return seed;
      replacesGaveUp = seed.languageSettings === 0;
      await this.#destroySeed(seed);
    } else if (seed !== undefined) {
      // why: safety rule 1: a seed whose simulator is gone has nothing left to delete, so its row goes and no `simctl` call is made.
      this.#sources.deleteRow(seed.sourceId);
    }
    return this.#makeSeed(resolved, specKey, replacesGaveUp);
  }

  async #bootThrowaway(throwaway: string, sourceId: string): Promise<void> {
    try {
      await this.#bootLine.take(throwaway, () =>
        this.#boot.bootAndWait(throwaway, sourceId, this.#fullBootTimeoutMs),
      );
    } catch (error: unknown) {
      // why: a seed that ran out of boot time is a boot timeout, as an Android seed's is.
      if (error instanceof BootTimeoutError) throw error;
      throw new DriverCrashError(`seed ${throwaway} did not boot: ${errorMessage(error)}`);
    }
  }

  async #makeSeed(
    resolved: ResolvedIosSpec,
    specKey: string,
    replacesGaveUp: boolean,
  ): Promise<ReadySeed> {
    // why: a `making` row of this process older than the longest a make can take belongs to a make that never ended.
    for (const row of this.#sources.makingRowsOfKindBefore(
      this.#maker(),
      specKey,
      this.#clock.now() - STALE_MAKING_MS,
    )) {
      await this.#removeLeftover(row);
    }
    const sourceId = this.#idGenerator.generate();
    this.#sources.insertMaking({
      createdAt: this.#clock.now(),
      deviceTypeId: resolved.deviceType.identifier,
      kind: "seed",
      maker: this.#maker(),
      model: resolved.spec.model,
      osVersion: resolved.spec.osVersion,
      runtimeBuild: resolved.runtime.build,
      runtimeId: resolved.runtime.identifier,
      setPath: this.#sourcesSet,
      sourceId,
      specKey,
    });
    let throwaway: string | undefined;
    let keepRow = false;
    let seedClone: string | undefined;
    try {
      await this.#ensureSourcesSet();
      const created = await this.#simctl.createSimulator(
        [
          "create",
          `simlock-seed-${sourceId}`,
          resolved.deviceType.identifier,
          resolved.runtime.identifier,
        ],
        {},
      );
      const printed = created.stdout.trim();
      // why: safety: the throwaway's UDID is joined onto the logs root and deleted, so a value that is not a UDID (an empty one would name the root itself) is refused before anything is recorded.
      if (!UDID_PATTERN.test(printed)) {
        throw new DriverCrashError("simctl create returned no device UDID");
      }
      throwaway = printed;
      this.#sources.setThrowaway(sourceId, throwaway);
      if (!this.#ownsDeviceSet) {
        // why: ADR 0048: in Xcode's set a simulator is Simlock's only by its mark, and a booted one keeps the clipboard sync it booted with.
        await this.#marks.writeMark(throwaway);
        await this.#deviceHub.disablePasteboardSync(throwaway);
      }
      await this.#bootThrowaway(throwaway, sourceId);
      const languageSettings = await this.#saveLanguageSettings(
        throwaway,
        sourceId,
        replacesGaveUp,
      );
      await this.#simctl.shutdown(throwaway);
      const cloned = await this.#simctl.createSimulator(
        ["clone", throwaway, `simlock-seed-${sourceId}`, this.#sourcesSet],
        { destination: this.#sourcesSet },
      );
      seedClone = cloned.stdout.trim();
      this.#sources.setUdid(sourceId, seedClone);
      const done = throwaway;
      const lineage = [done.toUpperCase()];
      throwaway = undefined;
      keepRow = true;
      await this.#deleteThrowaway(done, false);
      keepRow = false;
      const files = await this.#recordFiles(seedClone, lineage);
      this.#sources.markReady(sourceId, await this.#sizeOf(seedClone), {
        files,
        languageSettings,
        lineage,
      });
      return {
        deviceTypeId: resolved.deviceType.identifier,
        keepsDatabase: true,
        languageSettings,
        lineage,
        runtimeBuild: resolved.runtime.build,
        runtimeId: resolved.runtime.identifier,
        settled: false,
        sourceId,
        udid: seedClone,
      };
    } catch (error: unknown) {
      keepRow = await this.#undoFailedMake(seedClone, throwaway, keepRow);
      if (!keepRow) this.#sources.deleteRow(sourceId);
      throw error;
    }
  }

  /** why: what the make records of the first boot's language settings; a give-up is logged, and one in a make that replaced a seed that had given up is the last, so its line does not promise another make. */
  async #saveLanguageSettings(
    throwaway: string,
    sourceId: string,
    replacesGaveUp: boolean,
  ): Promise<LanguageSettings> {
    if (await this.#waitForLanguageSettings(throwaway)) return 1;
    this.#logger?.warn(
      `the first boot of seed ${sourceId} did not save its language settings in ${String(LANGUAGE_WAIT_MS)} ms; its copies boot slower${replacesGaveUp ? "" : ", and the next lease of its kind makes the seed again"}`,
    );
    return replacesGaveUp ? 2 : 0;
  }

  /** why: the first boot's language step can finish after the boot reports ready, and a copy of a seed saved before it redoes that step and rebuilds its app database; the wait ends at the key or at the limit, so a boot that never saves it costs a make a bounded time. */
  async #waitForLanguageSettings(udid: string): Promise<boolean> {
    const began = this.#clock.now();
    for (;;) {
      if (await this.#hasLanguageSettings(udid)) return true;
      const left = LANGUAGE_WAIT_MS - (this.#clock.now() - began);
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        this.#clock.setTimer(Math.min(LANGUAGE_POLL_MS, left), resolve);
      });
    }
  }

  /** why: a missing file, an empty one and a failed read all mean the first boot's language step has not saved its key yet. */
  async #hasLanguageSettings(udid: string): Promise<boolean> {
    const path = join(this.#deviceRoot, udid, ...LANGUAGE_SETTINGS_FILE);
    try {
      const { size } = await this.#filesystem.stat(path);
      if (size === 0) return false;
      return (await readRange(this.#filesystem, path, 0, size - 1)).includes(LANGUAGE_SETTINGS_KEY);
    } catch {
      return false;
    }
  }

  /** why: a failed make deletes what it created; the row stays only while a throwaway it could not delete still needs it. */
  async #undoFailedMake(
    seedClone: string | undefined,
    throwaway: string | undefined,
    keepRow: boolean,
  ): Promise<boolean> {
    if (seedClone !== undefined) {
      await this.#cleanUp(seedClone, "seed make", () => this.#deleteSeedSimulator(seedClone));
    }
    if (throwaway === undefined) return keepRow;
    return !(await this.#deleteThrowaway(throwaway, true).then(
      () => true,
      () => false,
    ));
  }

  /**
   * why: ADR 0061 §1: a `making` row another process left is a seed that process never finished, so
   * its simulator and row can be removed during an active driver’s first source read or explicit nuke cleanup.
   */
  async cleanupInterruptedSources(): Promise<void> {
    for (const row of this.#sources.makingRowsNotMadeBy(this.#maker())) {
      // why: an active driver cannot reach a set given up, and the row may be all that names an unmarked throwaway there, so it stays for the driver of that set.
      if (!this.#cleanupOnly && row.setPath !== this.#sourcesSet) continue;
      await this.#removeLeftover(row);
    }
  }

  async #removeLeftover(row: SourceRow): Promise<void> {
    try {
      await this.#deleteRecordedSource(row);
    } catch (error: unknown) {
      this.#logger?.warn(
        `could not remove leftover source ${row.udid ?? row.sourceId}: ${errorMessage(error)}`,
      );
    }
  }

  async #deleteRecordedSource(row: SourceRow): Promise<void> {
    if (row.setPath !== this.#sourcesSet) {
      throw new DriverCrashError(`Source ${row.sourceId} belongs to a different sources set`);
    }
    if (row.udid !== undefined) {
      const udid = row.udid;
      if (!UDID_PATTERN.test(udid)) {
        throw new DriverCrashError(
          `Refusing to delete source ${row.sourceId}: invalid simulator ID`,
        );
      }
      await this.#seedTurns.takeToDelete(udid, () =>
        this.#deleteSeedSimulator(udid, () => this.#proveSourcesRoot()),
      );
      if (row.throwawayUdid !== undefined) this.#sources.setUdid(row.sourceId, null);
    }
    if (row.throwawayUdid !== undefined) await this.#deleteRecordedThrowaway(row.throwawayUdid);
    this.#sources.deleteRow(row.sourceId);
  }

  async #deleteRecordedThrowaway(udid: string): Promise<void> {
    // why: ADR 0076 §1: an active driver deletes the throwaway its own `making` row names, marked or not, since a restart can fall between recording it and marking it; only nuke's cleanup driver (ADR 0128) needs the mark.
    // why: a row keeps naming the throwaway its make deleted, and a deleted simulator has no folder and so no mark in Xcode's set: there is no simulator to prove or to ask simctl about, only what `simctl delete` leaves behind.
    if (
      !this.#ownsDeviceSet &&
      UDID_PATTERN.test(udid) &&
      !(await this.#filesystem.exists(join(this.#deviceRoot, udid)))
    ) {
      await this.#removeThrowawayTraces(udid);
      return;
    }
    await this.#deleteThrowaway(udid, true, async () => {
      // why: the throwaway lives in the device set, so an owned set is what is proven; Xcode's set has no root, and there the sources root is.
      if (this.#rootOptions === undefined) await this.#proveSourcesRoot();
      else await ensureOwnedRoot({ ...this.#rootOptions, mustExist: true });
      if (
        !UDID_PATTERN.test(udid) ||
        (this.#cleanupOnly &&
          !this.#ownsDeviceSet &&
          !(await this.#marks.isMarkedByThisInstance(udid)))
      ) {
        throw new DriverCrashError(`Refusing to delete throwaway ${udid}: ownership is unproven`);
      }
    });
  }

  async #proveSourcesRoot(): Promise<void> {
    if (this.#rootOptions !== undefined) {
      await ensureOwnedRoot({ ...this.#rootOptions, mustExist: true });
      const details = await this.#filesystem.lstat(this.#sourcesSet);
      if (details.kind !== "directory") {
        throw new DriverCrashError(
          `Refusing to delete from sources set ${this.#sourcesSet}: expected a directory`,
        );
      }
      return;
    }
    await this.#ensureSourcesSet(true);
  }

  #maker(): string {
    this.#sourceMaker ??= this.#idGenerator.generate();
    return this.#sourceMaker;
  }

  async #destroySeed(seed: ReadySeed): Promise<void> {
    await this.#deleteSeedInTurn(seed.udid);
    this.#sources.deleteRow(seed.sourceId);
  }

  /** why: the log line naming the UDID is what tells the user which simulator a failed step left behind; the step's own error is still what the caller gets. */
  async #cleanUp(udid: string, step: string, remove: () => Promise<void>): Promise<void> {
    try {
      await remove();
    } catch (error: unknown) {
      this.#logger?.warn(
        `could not delete simulator ${udid} left by a failed ${step}: ${errorMessage(error)}`,
      );
    }
  }

  async #deleteSeedSimulator(udid: string, prove?: () => Promise<void>): Promise<void> {
    await this.#deleteIn(udid, this.#sourcesSet, true, prove);
    // why: the overrides and log folders live outside the device set, so `simctl delete` leaves them; a failed delete throws before this and keeps them.
    await this.#slimBoot.removeOverrides(udid);
    await this.deleteLogFolder(udid);
  }

  /** why: ADR 0076 §1: the throwaway lives in the device set and is deleted only through the `making` row that names it (ADR 0001 §6), with its log folder, which `simctl delete` leaves behind. */
  async #deleteThrowaway(
    udid: string,
    shutdownFirst: boolean,
    prove?: () => Promise<void>,
  ): Promise<void> {
    await this.#deleteIn(udid, undefined, shutdownFirst, prove);
    await this.#removeThrowawayTraces(udid);
  }

  async #removeThrowawayTraces(udid: string): Promise<void> {
    if (!this.#ownsDeviceSet) await this.#deviceHub.removePasteboardPreference(udid);
    await this.deleteLogFolder(udid);
  }

  /** why: `simctl delete` leaves the simulator's CoreSimulator log folder behind, so every deletion removes it; a failed removal is logged and never fails a delete that already succeeded. */
  async deleteLogFolder(udid: string): Promise<void> {
    // why: safety: the UDID is joined onto the logs root and deleted, so a value that is not a UDID (an empty one names the root itself, `../..` its grandparent) removes nothing.
    if (this.#logsRoot === undefined || !UDID_PATTERN.test(udid)) return;
    const path = join(this.#logsRoot, udid);
    try {
      await this.#filesystem.rm(path);
    } catch (error: unknown) {
      this.#logger?.warn(`could not delete log folder ${path}: ${errorMessage(error)}`);
    }
  }

  async #deleteIn(
    udid: string,
    set: string | undefined,
    shutdownFirst = false,
    prove?: () => Promise<void>,
  ): Promise<void> {
    if (shutdownFirst) {
      await prove?.();
      await this.#simctl.bestEffortShutdown(udid, set);
    }
    await prove?.();
    await this.#simctl.delete(udid, set);
  }

  async #ensureSourcesSet(mustExist = false): Promise<void> {
    if (this.#ownsDeviceSet) {
      await this.#filesystem.mkdirp(this.#sourcesSet, { mode: 0o700 });
      return;
    }
    await ensureOwnedRoot({
      filesystem: this.#filesystem,
      idGenerator: this.#idGenerator,
      instanceId: this.#instanceId,
      mustExist,
      path: this.#sourcesSet,
      platform: "ios",
    });
  }

  async #swapLineage(
    recorded: readonly SourceFile[],
    lineage: readonly string[],
    udid: string,
  ): Promise<void> {
    const started = this.#clock.now();
    const counts = await swapCopyFiles(this.#filesystem, join(this.#deviceRoot, udid), recorded, {
      lineage,
      own: udid,
    });
    this.#logger?.debug(
      `swapped ${String(counts.files)} files and ${String(counts.links)} links in ${String(this.#clock.now() - started)} ms for ${udid}; ${String(counts.unreadable)} unreadable, ${String(counts.missing)} missing`,
    );
  }

  /**
   * why: ADR 0104 §2: a copy keeps the app database its source recorded when the checksum rule fits
   * it, so the simulator does not rebuild it at boot; any other is deleted before the first boot.
   * Answers the paths kept, whose checksum is written after the swap.
   */
  async #keepAppDatabases(
    sourceId: string,
    udid: string,
    recorded: readonly SourceFile[],
  ): Promise<string[]> {
    const folder = join(this.#deviceRoot, udid, "data", "var", "db", "lsd");
    if (!(await this.#filesystem.exists(folder))) return [];
    const kept: string[] = [];
    for (const entry of await this.#filesystem.readdir(folder)) {
      if (!APP_DATABASE_FILE.test(entry)) continue;
      const path = join(folder, entry);
      const listed = recorded.some(
        (file) => file.kind === "file" && file.relativePath === `data/var/db/lsd/${entry}`,
      );
      const reason = !listed
        ? "not recorded by its source"
        : (await appDatabaseFits(this.#filesystem, path))
          ? undefined
          : "unknown format";
      if (reason === undefined) {
        kept.push(path);
        continue;
      }
      await this.#filesystem.rm(path);
      this.#warnNotKept(sourceId, reason);
    }
    return kept;
  }

  /** why: ADR 0104 §2: one line per source per daemon run tells an operator its copies rebuild the database, not one per lease. */
  #warnNotKept(sourceId: string, reason: string): void {
    if (this.#notKept.has(sourceId)) return;
    this.#notKept.add(sourceId);
    this.#logger?.warn(
      `app database of source ${sourceId} is not kept (${reason}); its copies rebuild it at boot`,
    );
  }

  #recordFiles(udid: string, lineage: readonly string[]): ReturnType<typeof recordLineageFiles> {
    return recordLineageFiles({
      filesystem: this.#filesystem,
      folder: join(this.#sourcesSet, udid),
      lineage,
      logger: this.#logger,
      sqlite: this.#sqliteOpener,
      udid,
    });
  }

  async #sizeOf(udid: string): Promise<number | undefined> {
    try {
      return await this.#filesystem.directorySize(join(this.#sourcesSet, udid));
    } catch {
      // why: a size that cannot be counted leaves the seed `ready` with no size; `doctor` then leaves it out.
      return undefined;
    }
  }

  /** why: ADR 0061 §3: a seed of a removed runtime can never be copied again, nor can a settle of it end; a stuck one is logged and the removal goes on. */
  async destroySeedsOf(runtimeId: string): Promise<void> {
    for (const row of this.#sources.readyRows()) {
      if (row.kind !== "seed" || row.runtimeId !== runtimeId || row.udid === undefined) continue;
      const udid = row.udid;
      try {
        await this.#deleteSeedInTurn(udid);
        this.#sources.deleteRow(row.sourceId);
      } catch (error: unknown) {
        this.#logger?.warn(
          `could not remove seed ${udid} of removed runtime ${runtimeId}: ${errorMessage(error)}`,
        );
      }
    }
    for (const row of this.#sources.settleRows()) {
      if (row.runtimeId === runtimeId) await this.#removeLeftover(row);
    }
  }
}

/** why: a seed built on a runtime whose build changed no longer matches it; with no build on either side only the runtime's presence is checked, and a provision always has the runtime. */
function seedIsStale(seed: ReadySeed, resolved: ResolvedIosSpec): boolean {
  if (seed.lineage === undefined) return true;
  // why: ADR 0104 §4: a settled seed saved before sources kept their app database holds none, so every copy of it would rebuild one at boot, for ever.
  if (seed.settled && !seed.keepsDatabase) return true;
  // why: a quick seed whose make gave up on the language settings has copies that redo the first boot's language step; it is made again once: a make that gave up a second time stores 2, and a seed with 2 is never made again.
  if (!seed.settled && seed.languageSettings === 0) return true;
  const current = resolved.runtime.build;
  return seed.runtimeBuild !== undefined && current !== undefined && seed.runtimeBuild !== current;
}

/** why: the phrase reads after "is stale:" in `doctor`, and is what a person acts on, so it names the runtime or device type by id; a simulator gone from the sources set is told last, with what to do, so a missing runtime is told first. */
function sourceStaleReason(
  row: SourceRow,
  catalog: SimctlCatalog,
  folders: ReadonlySet<string>,
): string | undefined {
  if (row.kind === "baseline" && row.lineage === undefined) {
    return row.savedWithoutLineage
      ? "saved from a simulator made before simulators stopped sharing folders; save it again from a new lease"
      : "saved before simulators stopped sharing folders; save it again";
  }
  return (
    catalogStaleReason(row, catalog) ??
    (row.udid !== undefined && !folders.has(row.udid) ? goneReason(row) : undefined)
  );
}

function goneReason(row: SourceRow): string {
  return row.kind === "baseline"
    ? "its simulator is gone; save it again"
    : "its simulator is gone; the next lease of its kind makes it again";
}

function catalogStaleReason(row: SourceRow, catalog: SimctlCatalog): string | undefined {
  const runtime = catalog.runtimes.find((entry) => entry.identifier === row.runtimeId);
  if (runtime === undefined) return `runtime ${row.runtimeId} is not installed`;
  if (
    row.runtimeBuild !== undefined &&
    runtime.build !== undefined &&
    row.runtimeBuild !== runtime.build
  ) {
    return `runtime ${row.runtimeId} changed from build ${row.runtimeBuild} to ${runtime.build}`;
  }
  if (!catalog.deviceTypes.some((entry) => entry.identifier === row.deviceTypeId)) {
    return `device type ${row.deviceTypeId} is not available`;
  }
  return undefined;
}

function seedSpecKey(resolved: ResolvedIosSpec): string {
  return kindKey(resolved.deviceType.identifier, resolved.runtime.identifier);
}

// why: SQLite hands a stored key back cut at its NUL, so a row's key is built from its ids, never copied from a row read.
function kindKey(deviceTypeId: string, runtimeId: string): string {
  return `${deviceTypeId}\u0000${runtimeId}`;
}

/** why: `launchctl list` prints `PID Status Label`; a running job has a pid, one not running `-`. */
function runningLaunchdLabels(stdout: string): string[] {
  const running: string[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*\d+\s+\S+\s+(\S.*?)\s*$/.exec(line);
    const label = match?.[1];
    if (label !== undefined && !label.includes(ONESHOT_LABEL)) running.push(label);
  }
  return running;
}
