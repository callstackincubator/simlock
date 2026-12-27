import { join } from "node:path";

import {
  BootTimeoutError,
  DriverCrashError,
  type DriverDevice,
  type DeviceSpec,
} from "../../../../driver-api/index.js";
import type { Clock, TimerHandle } from "../../../../ports/clock/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type {
  ProcessHandle,
  ProcessResult,
  ProcessRunner,
} from "../../../../ports/process/index.js";
import type { ProcessTable } from "../../../../ports/supervision/index.js";
import type { TcpProbe } from "../../../../ports/tcp/index.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import { AdbRegistrar } from "./adb-registrar.js";
import { deviceIdOf, type AdbTools } from "./adb-tools.js";
import { GRPC_PORT_OFFSET } from "./console-ports.js";
import type { AndroidDriverData } from "./data.js";
import { avdDriverConfig, type AndroidEmulatorLaunchOptions } from "./definition.js";
import { readRecordedGraphics, type Graphics } from "./avd-config.js";
import { AdapterWatch, NO_WATCH, type TrialWatch } from "./adapter-watch.js";
import { adapterWatchLimit, type AdapterTrial, type HostGpu } from "./host-gpu.js";
import { anyRunning, emulatorPidsOnPort } from "./emulator-pids.js";
import { EmulatorExitedError } from "./emulator-failures.js";
import { OWNERSHIP_PROBE_TIMEOUT_MS, type Ownership } from "./ownership.js";
import { emulatorHelpLists } from "../../sdk-paths.js";

// why: Measured at 60-71s for a cold boot to `sys.boot_completed` on an M-series Mac against
// Pixel 8 / API 35 (ADR-era hardware verification), against the 31s this first quoted.
// Under-quoting matters more than over-quoting: `Doctor` derives its stalled-transition
// threshold from this number, so a low estimate flags healthy boots on a slower machine.
export const COLD_BOOT_ESTIMATE_MS = 70_000;
const PORT_POLL_INTERVAL_MS = 2_000;
// why: a snapshot boot is ready 2.0 to 2.3 s after the start, so a probe every 2 s often waits a whole extra interval (#2287).
const EARLY_POLL_INTERVAL_MS = 100;
// why: kept under REGISTRATION_RETRY_AFTER_MS so a 100 ms probe never also re-announces the emulator.
const EARLY_POLL_WINDOW_MS = 5_000;
// why: how long an emulator that was asked to stop may take to exit, whatever the boot deadline is.
const EMULATOR_EXIT_TIMEOUT_MS = 180_000;
// why: a busy host can lose one 5 s answer of a healthy emulator, and one that is exiting stays listed for a moment; past these the stop fails rather than guess.
const OWNER_PROBES = 5;
// why: how long the process Node holds for an emulator may outlive the emulator once adb stopped listing it (see `shutdown`); the `emulator -kill` helpers sleep 20 s.
const WRAPPER_GRACE_MS = 30_000;
// why: After this long without an answer from a serial, the emulator's own registration is
// assumed lost and Simlock re-sends it. Long enough that a normally-booting emulator has
// already attached, short enough that a lost announcement costs seconds, not the whole
// boot deadline.
const REGISTRATION_RETRY_AFTER_MS = 5_000;
// why: A defense-in-depth bound on the wait that follows a SIGKILL: NodeProcessHandle#wait
// already settles shortly after `exit`, but this keeps a pathologically slow reap
// from ever turning a "we already killed it" cleanup into an unbounded await.
export const SIGKILL_REAP_TIMEOUT_MS = 5_000;
const EMULATOR_LOG_TAIL_BYTES = 8_192;
const EMULATOR_LOG_TAIL_LINES = 10;
const SNAPSHOT_BOOT_ESTIMATE_MS = 4_000;

export const WIFI_PER_EMULATOR_FLAGS = ["-feature", "-WiFiPacketStream"] as const;

const DEFAULT_EMULATOR_LAUNCH = avdDriverConfig.defaults.emulator;

const EMULATOR_HELP_TIMEOUT_MS = 30_000;

export interface SnapshotColdBootDiagnostic {
  readonly deviceId: string;
  readonly kind: "snapshot-cold-boot";
  readonly readyAfterMs: number;
}

export interface EmulatorOptions {
  readonly adb: string;
  readonly adbServerPort: number;
  readonly adbTools: AdbTools;
  readonly clock: Clock;
  readonly deviceRoot: string;
  readonly emulator: string;
  readonly emulatorLaunch: AndroidEmulatorLaunchOptions | undefined;
  /** why: the worker's `android.dnsServers`, passed as `-dns-server` on every launch. */
  readonly dnsServers?: readonly string[] | undefined;
  readonly filesystem: Filesystem;
  readonly hostGpu: HostGpu;
  readonly onDiagnostic: ((diagnostic: SnapshotColdBootDiagnostic) => void) | undefined;
  readonly ownership: Ownership;
  readonly processRunner: ProcessRunner;
  readonly processTable: ProcessTable | undefined;
  readonly bootTimeoutMs: number;
  readonly tcpProbe: TcpProbe;
}

export class Emulator {
  readonly #options: EmulatorOptions;
  readonly #registrar: AdbRegistrar;
  /** why: the pids a stop with no handle recorded, by AVD folder, until they are seen gone: a stop that fails leaves them, so the retry, which may find no serial in adb, waits for them too. */
  readonly #unexited = new Map<string, readonly number[]>();
  #acceptsCrashReportMode: Promise<readonly string[]> | undefined;
  #version: { readonly answer: Promise<string>; readonly binary: string } | undefined;

  constructor(options: EmulatorOptions) {
    this.#options = options;
    this.#registrar = new AdbRegistrar({
      serverPort: options.adbServerPort,
      tcp: options.tcpProbe,
    });
  }

  /**
   * why: `emulator -version` starts the binary, and its answer changes only when the launcher file does, so it is kept per the launcher's identity, size and modification time, taken before the run so a replacement during it is seen at the next call. A run that fails is not kept.
   */
  async version(): Promise<string> {
    const { adbTools, emulator, filesystem } = this.#options;
    const { identity, modifiedAtMs, size } = await filesystem.stat(emulator);
    const binary = `${identity}:${size}:${modifiedAtMs}`;
    if (this.#version?.binary !== binary) {
      const kept = { answer: adbTools.emulatorVersion(), binary };
      this.#version = kept;
      kept.answer.catch(() => {
        if (this.#version === kept) this.#version = undefined;
      });
    }
    return this.#version.answer;
  }

  /**
   * why: Announces an emulator to Simlock's adb server, which with the scanner off is what
   * attaches it (see `AdbRegistrar`). Always best-effort: the emulator announces itself
   * too, so a failure here is usually a duplicate of something that already worked, and
   * failing a boot over it would trade a working device for a redundant message.
   */
  async register(consolePort: number): Promise<void> {
    try {
      await this.#registrar.register(consolePort + 1);
    } catch {}
  }

  /**
   * why: a dump an earlier crash left in a crash database makes the emulator open a modal consent dialog at launch, which blocks its main thread before any port opens; `never` skips the dialog and deletes the dumps in the database it reads, so `#env` points that at Simlock's own root and never at the user's shared one. An older emulator (36.1.9) exits at `unknown option` on the flag (#1297), so it is passed only when `-help` lists it; the answer is kept for the process, and a `-help` that fails leaves the flag out.
   */
  #crashReportFlags(): Promise<readonly string[]> {
    this.#acceptsCrashReportMode ??= this.#options.processRunner
      .run(this.#options.emulator, ["-help"], { timeoutMs: EMULATOR_HELP_TIMEOUT_MS })
      .then((result) =>
        emulatorHelpLists(`${result.stdout}\n${result.stderr}`, "-crash-report-mode")
          ? ["-crash-report-mode", "never"]
          : [],
      )
      .catch(() => []);
    return this.#acceptsCrashReportMode;
  }

  /**
   * why: `-crash-report-mode never` deletes every dump in the crash database the emulator reads, and
   * by default that is `/tmp/android-<user>/emu-crash-<version>.db`, shared with Android Studio and
   * the user's own emulators. A database inside Simlock's own root keeps those dumps untouched.
   */
  #env(data: AndroidDriverData): NodeJS.ProcessEnv {
    return {
      ...this.#options.adbTools.env(),
      ...(data.avdHome === undefined ? {} : { ANDROID_AVD_HOME: data.avdHome }),
      ANDROID_EMU_CRASH_REPORTING_DATABASE: join(this.#options.deviceRoot, "emu-crash.db"),
    };
  }

  /**
   * why: An orphan found after a restart has no handle and no usable serial, so the emulator
   * running its AVD is found by asking each attached one which AVD folder it runs. Deletion is
   * refused when that emulator does not exit in time, never done under a live process.
   */
  async stopUnowned(data: AndroidDriverData): Promise<void> {
    const { settledSerials } = await this.#options.adbTools.scanSerials();
    const serials = await this.#options.ownership.serialsRunningAvd(data, settledSerials);
    await this.#stopWithoutHandle(data, serials);
  }

  /** why: `serials` were proven to be the device's own, but the process table can take over a minute to read (#2925), so each is proven again right before its `emu kill`. */
  async #stopWithoutHandle(data: AndroidDriverData, serials: readonly string[]): Promise<void> {
    await this.#recordPids(
      data,
      serials.map((serial) => Number(/^emulator-(\d+)$/.exec(serial)?.[1])),
    );
    const killed: string[] = [];
    for (const serial of serials) {
      if (await this.#killOnceProven(data, serial)) killed.push(serial);
    }
    await this.#waitForEmulatorsToExit(data, killed);
  }

  /** why: answers whether `emu kill` was sent, so its serial is waited for. A serial another emulator took, or that left adb, says nothing more of this device, whose recorded pids alone are then waited for. */
  async #killOnceProven(data: AndroidDriverData, serial: string): Promise<boolean> {
    for (let probe = 1; ; probe += 1) {
      const owner = await this.#options.ownership.ownerOf({ ...data, serial });
      if (owner === "own") {
        await this.#sendKill(serial);
        return true;
      }
      if (owner === "other") return false;
      const scan = await this.#options.adbTools.scanSerials();
      // why: a serial in transition is not named, so any may be this one.
      if (!scan.settledSerials.includes(serial) && !scan.unattributableTransitionalSerial) {
        return false;
      }
      if (probe >= OWNER_PROBES) {
        throw new DriverCrashError(
          `Refusing to stop ${deviceIdOf(data)}: could not tell which AVD the emulator on ${serial} runs`,
        );
      }
      await this.#options.adbTools.delay(PORT_POLL_INTERVAL_MS);
    }
  }

  async #sendKill(serial: string): Promise<void> {
    await this.#options.processRunner.run(this.#options.adb, ["-s", serial, "emu", "kill"], {
      env: this.#options.adbTools.env(),
      timeoutMs: OWNERSHIP_PROBE_TIMEOUT_MS,
    });
  }

  /** why: with no process handle adb dropping a serial is not the emulator's exit, since the serial can leave before the process ends (#2358): the folder waits for the `qemu-system` pids recorded before `emu kill` too, and a table that cannot be read counts as running. */
  async #recordPids(data: AndroidDriverData, ports: readonly number[]): Promise<void> {
    const table = this.#options.processTable;
    if (table === undefined || ports.length === 0) return;
    const processes = await table.list().catch((error: unknown) => {
      throw new DriverCrashError(
        `Refusing to delete ${deviceIdOf(data)}: the process table could not be read: ${errorMessage(error)}`,
      );
    });
    const folder = this.#options.adbTools.avdFolder(data);
    const recorded = ports.flatMap((port) => emulatorPidsOnPort(processes, port));
    this.#unexited.set(folder, [...new Set([...(this.#unexited.get(folder) ?? []), ...recorded])]);
  }

  async #waitForEmulatorsToExit(data: AndroidDriverData, serials: string[]): Promise<void> {
    const folder = this.#options.adbTools.avdFolder(data);
    const watched = this.#unexited.get(folder);
    const startedAt = this.#options.clock.now();
    let remaining = serials;
    while (true) {
      remaining = remaining.length > 0 ? await this.#stillAttached(remaining) : [];
      if (remaining.length === 0 && !(await anyRunning(this.#options.processTable, watched))) {
        this.#unexited.delete(folder);
        return;
      }
      if (this.#options.clock.now() - startedAt >= EMULATOR_EXIT_TIMEOUT_MS) {
        throw new DriverCrashError(
          `Refusing to delete ${deviceIdOf(data)}: its emulator${remaining.length > 0 ? ` on ${remaining.join(", ")}` : ""} did not exit`,
        );
      }
      await this.#options.adbTools.delay(PORT_POLL_INTERVAL_MS);
    }
  }

  async #serialLeft(data: AndroidDriverData): Promise<boolean> {
    return (await this.#stillAttached([data.serial])).length === 0;
  }

  async #stillAttached(serials: string[]): Promise<string[]> {
    const attached = (await this.#options.adbTools.scanSerials()).settledSerials;
    return serials.filter((serial) => attached.includes(serial));
  }

  #logPath(data: AndroidDriverData): string {
    return join(this.#options.adbTools.avdFolder(data), "emulator.log");
  }

  /** why: bounded, since an emulator that ran a while may have written a lot before it exited. */
  async #logLines(logPath: string): Promise<readonly string[]> {
    try {
      const { size } = await this.#options.filesystem.stat(logPath);
      const text = await this.#options.filesystem.readFileFrom(
        logPath,
        Math.max(0, size - EMULATOR_LOG_TAIL_BYTES),
      );
      return text
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "")
        .slice(-EMULATOR_LOG_TAIL_LINES);
    } catch {
      return ["(the emulator's log could not be read)"];
    }
  }

  /** why: ADR 0120 §5: the first boot of a host GPU trial is also watched for the adapter its log names, which ends the wait when the GPU is not one. Its limit counts from the emulator's own start, not from the `-help` probe before it. */
  #adapterWatch(
    trial: AdapterTrial,
    logPath: string,
    spawnedAt: number,
    signal: AbortSignal | undefined,
  ): AdapterWatch {
    return new AdapterWatch({
      clock: this.#options.clock,
      delay: (milliseconds, abort) => this.#options.adbTools.delay(milliseconds, abort),
      limitMs: adapterWatchLimit(this.#options.bootTimeoutMs),
      readLog: () => this.#readLog(logPath),
      signal,
      startedAt: spawnedAt,
      tail: () => this.#logLines(logPath),
      trial,
    });
  }

  /** why: the whole log, `undefined` when it cannot be read: the trial reads it again and again while the emulator runs. */
  async #readLog(logPath: string): Promise<string | undefined> {
    try {
      return await this.#options.filesystem.readFile(logPath);
    } catch {
      return undefined;
    }
  }

  /** why: a snapshot that did not load cold-boots the same disk, which the diagnostic `snapshot-cold-boot` shows. */
  async #reportColdBoot(
    data: AndroidDriverData,
    logPath: string,
    readyAfterMs: number,
  ): Promise<void> {
    if (await this.#snapshotLoaded(logPath)) return;
    this.#options.onDiagnostic?.({
      deviceId: deviceIdOf(data),
      kind: "snapshot-cold-boot",
      readyAfterMs,
    });
  }

  /** why: an unreadable log counts as loaded, since a diagnostic about a snapshot must never fail a boot that succeeded. */
  async #snapshotLoaded(logPath: string): Promise<boolean> {
    try {
      return (await this.#options.filesystem.readFile(logPath)).includes(
        "Successfully loaded snapshot '",
      );
    } catch {
      return true;
    }
  }

  async waitForReadiness(
    data: AndroidDriverData,
    startedAt: number,
    abandoned: () => boolean = () => false,
    signal?: AbortSignal,
    limitMs: number = this.#options.bootTimeoutMs,
  ): Promise<void> {
    const { adbTools, clock } = this.#options;
    while (!abandoned()) {
      signal?.throwIfAborted();
      const completed = await this.#bootProbe(
        data,
        startedAt,
        ["getprop", "sys.boot_completed"],
        signal,
        limitMs,
      );
      if (completed.code !== 0) {
        // why: A serial that will not answer is a serial the server has no transport for, which
        // is the same evidence "absent from `adb devices`" would give and costs no extra
        // round trip. Past the grace period, assume the emulator's own announcement was
        // lost -- with the scanner off nothing else will ever re-send it -- and re-announce.
        if (clock.now() - startedAt >= REGISTRATION_RETRY_AFTER_MS) {
          await this.register(data.port);
        }
        await adbTools.delay(
          Math.min(
            bootPollIntervalMs(clock.now() - startedAt, PORT_POLL_INTERVAL_MS),
            limitMs - (clock.now() - startedAt),
          ),
          signal,
        );
        continue;
      }
      if (completed.stdout.trim() === "1") {
        if (await this.#bootSettled(data, startedAt, signal, limitMs)) return;
      }

      await adbTools.delay(
        Math.min(
          bootPollIntervalMs(
            clock.now() - startedAt,
            Math.min(PORT_POLL_INTERVAL_MS, (clock.now() - startedAt) / 10),
          ),
          limitMs - (clock.now() - startedAt),
        ),
        signal,
      );
    }
  }

  /**
   * why: After a snapshot load both boot properties pass before `pm` answers, so a device granted
   * then fails its first install or package query.
   */
  async #bootSettled(
    data: AndroidDriverData,
    startedAt: number,
    signal: AbortSignal | undefined,
    limitMs: number,
  ): Promise<boolean> {
    const command = ["getprop", "init.svc.bootanim"];
    const bootAnimation = await this.#bootProbe(data, startedAt, command, signal, limitMs);
    if (bootAnimation.code !== 0) {
      throw new DriverCrashError(
        `${this.#options.adb} -s ${data.serial} shell ${command.join(" ")} failed: ${bootAnimation.stderr || bootAnimation.stdout}`,
      );
    }
    const stopped = bootAnimation.stdout.trim();
    if (stopped !== "" && stopped !== "stopped") return false;
    await this.#options.ownership.confirmAvdAnswers(data);
    signal?.throwIfAborted();
    const answer = await this.#bootProbe(
      data,
      startedAt,
      ["pm", "path", "android"],
      signal,
      limitMs,
    );
    return answer.code === 0 && answer.stdout.includes("package:");
  }

  /**
   * why: the one place the boot deadline is kept. A probe is given what is left of it, not a limit
   * of its own: read only between probes, the deadline would not end a boot whose adb never
   * answers.
   */
  async #bootProbe(
    data: AndroidDriverData,
    startedAt: number,
    command: readonly string[],
    signal?: AbortSignal,
    limitMs: number = this.#options.bootTimeoutMs,
  ): Promise<ProcessResult> {
    const { adb, adbTools, clock, processRunner } = this.#options;
    const left = limitMs - (clock.now() - startedAt);
    if (left <= 0) throw new BootTimeoutError(data.avdName);
    const answer = await processRunner.run(adb, ["-s", data.serial, "shell", ...command], {
      env: adbTools.env(),
      timeoutMs: left,
      ...(signal === undefined ? {} : { signal }),
    });
    signal?.throwIfAborted();
    if (answer.endedBy === "timeout") throw new BootTimeoutError(data.avdName);
    return answer;
  }

  /** why: the boot's deadline error carries no account of why it stalled; the emulator's own log does, and a failed seed make deletes the file. */
  async #withLogTail(error: unknown, data: AndroidDriverData, logPath: string): Promise<unknown> {
    if (!(error instanceof BootTimeoutError)) return error;
    const logLines = await this.#logLines(logPath);
    return new BootTimeoutError(
      data.avdName,
      `did not finish within ${this.#options.bootTimeoutMs} ms; the emulator's log ends:\n${logLines.join("\n")}`,
    );
  }

  /** why: the window and GPU a source was made under are read from the AVD this start boots, since its snapshot loads only under them; an AVD with no record takes the wanted ones. */
  async #graphicsOf(data: AndroidDriverData): Promise<Graphics> {
    return (
      (await readRecordedGraphics(
        this.#options.filesystem,
        this.#options.adbTools.avdFolder(data),
      )) ?? (await this.#options.hostGpu.launchGraphics())
    );
  }

  async #exitedBeforeBoot(
    data: AndroidDriverData,
    logPath: string,
    result: ProcessResult,
  ): Promise<EmulatorExitedError> {
    const termination =
      result.signal === undefined ? `code ${result.code ?? "none"}` : `signal ${result.signal}`;
    const logLines = await this.#logLines(logPath);
    return new EmulatorExitedError(
      `The emulator for ${data.avdName} exited (${termination}) before it booted:\n${logLines.join("\n")}`,
      termination,
      logLines,
    );
  }

  /** why: an emulator that dies after `boot_completed` fails an adb probe before its exit is read; the probe's error is a symptom, and the exit is the cause a caller acts on. */
  async #causeOf(
    error: unknown,
    exitResult: ProcessResult | undefined,
    data: AndroidDriverData,
    logPath: string,
  ): Promise<unknown> {
    if (exitResult === undefined || error instanceof EmulatorExitedError) return error;
    return await this.#exitedBeforeBoot(data, logPath, exitResult);
  }

  async #emptyLog(data: AndroidDriverData, logPath: string): Promise<void> {
    try {
      await this.#options.filesystem.writeFileInPlace(logPath, "", { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // why: `Driver.makeReady` answers a device it cannot boot with `DriverCrashError`, a deleted one included.
      throw new DriverCrashError(`The AVD folder of ${data.avdName} is gone, so it cannot boot`);
    }
  }

  async start(
    data: AndroidDriverData,
    launchArgs: readonly string[],
    fromSnapshot: boolean,
    signal?: AbortSignal,
    trial?: AdapterTrial,
  ): Promise<ProcessHandle> {
    const startedAt = this.#options.clock.now();
    const logPath = this.#logPath(data);
    await this.#emptyLog(data, logPath);
    // why: a stop that landed during the log write must not start `emulator -help`, which holds for 30 s and has no signal of its own; one that lands during it ends this wait at once, and the shared answer is kept for the next start.
    const crashReportFlags = await this.#untilAborted(() => this.#crashReportFlags(), signal);
    signal?.throwIfAborted();
    const graphics = await this.#graphicsOf(data);
    signal?.throwIfAborted();
    // why: the output goes to a file so a launch that dies at once leaves its own error line to quote (#1199); `unref()` because an emulator outlives the daemon by design
    // (the backend adopts it after a restart) and is reaped through adb and
    // by pid, never by awaiting its exit. Left referenced, its handle and stdio pipes would hold
    // the event loop open, and a `daemon stop` that had logged "Daemon stopped" would leave
    // the process alive for as long as any emulator ran.
    const handle = this.#options.processRunner.spawn(
      this.#options.emulator,
      [
        "-avd",
        data.avdName,
        "-port",
        String(data.port),
        "-no-snapshot-save",
        "-grpc",
        String(data.port + GRPC_PORT_OFFSET),
        "-grpc-use-token",
        ...crashReportFlags,
        ...emulatorLaunchFlags(this.#options.emulatorLaunch, graphics),
        ...(this.#options.dnsServers === undefined
          ? []
          : ["-dns-server", this.#options.dnsServers.join(",")]),
        ...launchArgs,
      ],
      // why: on Windows a kill otherwise ends `emulator.exe` alone, and its qemu child keeps
      // running with the guest's RAM. Not a tree or process-group kill: qemu's `netsimd` serves
      // every emulator.
      { env: this.#env(data), killChildren: true, outlivesCaller: true, stdio: { file: logPath } },
    );
    handle.unref();
    const spawnedAt = this.#options.clock.now();
    // why: No announcement here, deliberately. adb answers `host:emulator:<port>` by connecting
    // *out* to that port, and the emulator has not opened it yet a millisecond after the
    // spawn -- so a call here could only ever fail, and with the scanner off nothing drains
    // adb's retry queue afterwards. The announcement that can land is the one in
    // `waitForReadiness`, once the serial has stayed silent past the grace period.

    // why: an emulator that exits before it boots never will; waiting out the boot timeout for it hides the reason it left in its log.
    let waiting = true;
    let exitResult: ProcessResult | undefined;
    const exited = handle.wait().then(async (result): Promise<never> => {
      if (!waiting) return new Promise<never>(() => undefined);
      exitResult = result;
      throw await this.#exitedBeforeBoot(data, logPath, result);
    });
    exited.catch(() => undefined);
    const readiness = this.waitForReadiness(data, startedAt, () => !waiting, signal);
    readiness.catch(() => undefined);
    const watch: TrialWatch =
      trial === undefined ? NO_WATCH : this.#adapterWatch(trial, logPath, spawnedAt, signal);
    const refusal = watch.run(() => waiting);
    refusal.catch(() => undefined);
    try {
      await Promise.race([readiness, exited, refusal]);
      await watch.conclude(undefined);
    } catch (error: unknown) {
      waiting = false;
      const cause = await this.#causeOf(error, exitResult, data, logPath);
      handle.kill("SIGKILL");
      await this.waitForExit(handle, SIGKILL_REAP_TIMEOUT_MS);
      // why: a probe of the abandoned loop that still runs would start an adb command after an adb server that stopped, which starts one on its port again (#1200).
      if (signal?.aborted === true) await readiness.catch(() => undefined);
      if (signal?.aborted === true) throw signal.reason;
      await watch.conclude(cause);
      throw await this.#withLogTail(cause, data, logPath);
    }
    waiting = false;

    if (fromSnapshot)
      await this.#reportColdBoot(data, logPath, this.#options.clock.now() - startedAt);
    return handle;
  }

  // why: async so a device id that does not match its AVD rejects the promise `estimate` returns, as it did before this part existed; the lease coordinator's fallback reads a rejection and never a throw.
  async bootEstimate(
    device: DriverDevice,
    purpose: "prepare" | "recover" | undefined,
    spec: DeviceSpec,
  ): Promise<number> {
    if (spec.physical || purpose === "recover") return COLD_BOOT_ESTIMATE_MS;
    return this.#options.adbTools.dataFor(device).avdHome === undefined
      ? COLD_BOOT_ESTIMATE_MS
      : SNAPSHOT_BOOT_ESTIMATE_MS;
  }

  /** why: `signal` is a make's own: the ownership probe and the `emu kill` after it are commands, so neither starts once it aborted. */
  async shutdown(
    data: AndroidDriverData,
    handle: ProcessHandle | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (handle === undefined) {
      // why: an emulator of an earlier daemon has no handle to wait on, and adb lists its serial for
      // a moment after the kill. The `destroy` that follows asks every listed serial for its AVD
      // path, and one that no longer answers refuses the delete (#1759).
      if (data.port > 0 && (await this.#options.ownership.serialIsOwn(data))) {
        await this.#stopWithoutHandle(data, [data.serial]);
      }
      return;
    }
    const killed = await this.#killIfOwn(data, signal);

    // why: on Windows the handle is a `conhost.exe` wrapper (#1759), which lives while any process
    // on its console does: the `emulator -kill` helpers for 20 s after qemu is gone, and for as long
    // as another emulator runs, the `netsimd` qemu started. So a handle still running after the
    // grace, with adb no longer listing the killed emulator, is the wrapper alone, and is ended.
    let exited = await this.waitForExit(handle, WRAPPER_GRACE_MS);
    // why: `adb devices` is a command, so a stop that landed in the grace starts none.
    if (!exited) signal?.throwIfAborted();
    if (!exited && !(killed && (await this.#serialLeft(data)))) {
      signal?.throwIfAborted();
      exited = await this.waitForExit(handle, EMULATOR_EXIT_TIMEOUT_MS - WRAPPER_GRACE_MS);
    }
    if (!exited) {
      handle.kill("SIGKILL");
      await this.waitForExit(handle, SIGKILL_REAP_TIMEOUT_MS);
    }
  }

  /** why: answers whether `emu kill` was sent; it is a command, so a stop that lands during the ownership probe starts none. */
  async #killIfOwn(data: AndroidDriverData, signal: AbortSignal | undefined): Promise<boolean> {
    if (data.port <= 0) return false;
    if (!(await this.#options.ownership.serialIsOwn(data))) return false;
    signal?.throwIfAborted();
    await this.#sendKill(data.serial);
    return true;
  }

  /** why: a wait on work that has no signal of its own (the shared flag probe) ends with the signal's reason as soon as it aborts. */
  async #untilAborted<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return work();
    signal.throwIfAborted();
    let stop: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([work(), aborted]);
    } finally {
      if (stop !== undefined) signal.removeEventListener("abort", stop);
    }
  }

  async waitForExit(handle: ProcessHandle, timeoutMs: number): Promise<boolean> {
    let timer: TimerHandle | undefined;
    try {
      return await Promise.race([
        handle.wait().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = this.#options.clock.setTimer(timeoutMs, () => resolve(false));
        }),
      ]);
    } finally {
      // why: An armed timer holds the event loop open, so a stopped daemon would outlive it (#237).
      if (timer !== undefined) {
        this.#options.clock.cancel(timer);
      }
    }
  }
}

function bootPollIntervalMs(ageMs: number, afterWindowMs: number): number {
  return ageMs < EARLY_POLL_WINDOW_MS ? EARLY_POLL_INTERVAL_MS : afterWindowMs;
}

function emulatorLaunchFlags(
  configured: AndroidEmulatorLaunchOptions = DEFAULT_EMULATOR_LAUNCH,
  graphics: Graphics,
): string[] {
  const launch = { ...configured, ...graphics };
  return [
    // why: #1586: a copy restores its seed's Wi-Fi MAC from the snapshot, so on netsim's one shared Wi-Fi network every copy but one is dropped; with the packet stream off each emulator has its own Wi-Fi router.
    ...WIFI_PER_EMULATOR_FLAGS,
    ...(launch.headless ? ["-no-window"] : []),
    ...(launch.gpu === "auto" ? [] : ["-gpu", launch.gpu]),
    ...(launch.audio ? [] : ["-no-audio"]),
    ...(launch.bootAnimation ? [] : ["-no-boot-anim"]),
  ];
}
