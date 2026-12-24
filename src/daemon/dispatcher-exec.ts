import type { z } from "zod";

import type { OPERATIONS } from "../contract/operations/index.js";
import { toDriverDevice, type PassthroughCommand } from "../driver-api/index.js";
import type { LeaseRecord } from "../core/domain/index.js";
import type { PassthroughResolver } from "../core/index.js";
import { UnknownLeaseError } from "../core/errors/index.js";
import {
  LeaseFilesError,
  type LeaseFileView,
  type LeaseFiles,
  type LeaseFilesGrant,
} from "../lease-files/index.js";
import {
  exitCodeOf,
  InputStreamFailedError,
  ProcessSpawnError,
  type ProcessRunner,
  type ProcessStreamOptions,
  type StreamingProcessHandle,
  type StreamingProcessResult,
} from "../ports/process/index.js";
import type { TimerHandle } from "../ports/clock/index.js";
import { DispatchError, type DispatchSession } from "../dispatch/index.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";
import type { ExecRun, ExecRuns } from "./exec-runs.js";

/** why: The `Promise.race` marker for "the timeout won". A unique object rather than a string, so
 * it can never collide with something a `StreamingProcessHandle` could resolve with. */
const EXEC_EXPIRED = Symbol("exec-expired");

/** why: The same marker for "the lease or the daemon ended first". */
const EXEC_STOPPED = Symbol("exec-stopped");

type ExecInput = z.infer<(typeof OPERATIONS)["device.exec"]["input"]>;

type LeasedDeviceRecord = DispatcherOptions["registry"]["snapshot"]["devices"][number];

interface ExecPorts {
  readonly execRuns: ExecRuns;
  readonly files: Pick<LeaseFiles, "folderOf" | "openFile">;
  readonly passthrough: PassthroughResolver;
  readonly processRunner: ProcessRunner;
}

export class ExecHandlers {
  constructor(private readonly options: DispatcherOptions) {}

  /**
   * why: Resolution only: the daemon builds the command and never runs it. Spawning it here would
   * attach a user's interactive `adb shell` to the daemon's stdio, and the CLI is the process
   * that actually has a terminal (ADR 0001, decision 7).
   *
   * Both failure modes leave as their own typed errors -- `PassthroughRefusedError` for a verb
   * the driver will not proxy, `UnknownPassthroughToolError` for a tool no driver claims -- so
   * `errorCode` maps them to `PASSTHROUGH_REFUSED` / `UNKNOWN_PASSTHROUGH_TOOL` and
   * `DaemonServer#describeError` still gets the chance to append the driver's refusal summary.
   */
  readonly driverPassthrough: Handler<"driver.passthrough"> = async (input, session) => {
    if (this.options.passthrough === undefined) {
      throw new DispatchError("INTERNAL", "Tool passthrough is unavailable");
    }
    const command = await this.options.passthrough.passthrough(input.tool, undefined, input.args);
    // why: ADR 0094 §2: the caller runs the resolved command itself and keeps this connection open while it does, so the requester's leases count as in use until the connection closes; a refused command never gets here.
    if (input.requesterId !== undefined && session.connectionClosed !== undefined) {
      this.#holdUntilClosed(input.requesterId, session.connectionClosed);
    }
    return command;
  };

  #holdUntilClosed(requesterId: string, closed: AbortSignal): void {
    const ends = this.options.registry.snapshot.leases
      .filter((lease) => lease.requesterId === requesterId)
      .map((lease) => this.options.leases.use.hold(lease.id));
    const endAll = () => {
      for (const end of ends) end();
    };
    if (closed.aborted) endAll();
    else closed.addEventListener("abort", endAll, { once: true });
  }

  /**
   * why: ADR 0005 §19a: the same command `driver.passthrough` would have handed back, run here
   * instead of there. Everything a passthrough already decides is reused verbatim -- which
   * flag scopes the tool to this daemon's root, which verbs the driver refuses -- because it
   * is the same driver call: `driverPassthrough` above passes no device, this handler passes
   * the lease's device and the lease's platform, and it also spawns the result.
   *
   * `leaseId` is checked against the registry here so an id that names no lease answers
   * `UNKNOWN_LEASE` rather than running a command (`authorize`'s `ownsLease` deliberately lets
   * an unknown id through so this handler can say that -- see `roles.ts`). Which device the
   * command touches is the driver's answer: it fills the lease's device in where the tool
   * expects it and refuses a command that names another (ADR 0047 §1-2); this daemon parses
   * none of the arguments. That is the same accident boundary ADR 0001 draws for the local
   * wrappers, reached over the wire.
   *
   * Nothing is buffered: each chunk goes straight to `session.onOutput` as it arrives (§19e),
   * so a command that writes a gigabyte costs this process nothing, and a client sees the
   * first line while the command is still running.
   */
  readonly deviceExec: Handler<"device.exec"> = async (input, session) => {
    const ports = this.#execPorts();
    // why: checked here, not as a refinement on the shared input, which `.omit()` could no longer build `run_on_device` from.
    if (input.stdin !== undefined && input.stdinFile !== undefined) {
      throw new DispatchError("BAD_REQUEST", "Give stdin or stdinFile, not both");
    }
    const { lease, record } = this.#leasedDevice(input.leaseId);
    // why: ADR 0139 §1: begun in the same step as the lease's read, so an end of the lease from here on is seen, also while the command is still being resolved.
    return ports.execRuns.during(lease, async (run) => {
      try {
        return await this.#execOnLease({ input, lease, ports, record, run }, session);
      } catch (error) {
        // why: a lease that ended before the command started took its folder with it, so whatever failed after that is the lease's end.
        if (!run.started) run.throwIfStopped(commandLine(input));
        throw error;
      }
    });
  };

  #execPorts(): ExecPorts {
    const { execRuns, leaseFiles, passthrough, processRunner } = this.options;
    if (passthrough === undefined) {
      throw new DispatchError("INTERNAL", "Tool passthrough is unavailable");
    }
    if (processRunner === undefined || execRuns === undefined) {
      throw new DispatchError("INTERNAL", "Command execution is unavailable");
    }
    if (leaseFiles === undefined) {
      throw new DispatchError("INTERNAL", "Lease files are unavailable");
    }
    return { execRuns, files: leaseFiles, passthrough, processRunner };
  }

  #leasedDevice(leaseId: string): {
    readonly lease: LeaseRecord;
    readonly record: LeasedDeviceRecord;
  } {
    const { devices, leases } = this.options.registry.snapshot;
    const lease = leases.find((candidate) => candidate.id === leaseId);
    const record = devices.find((candidate) => candidate.id === lease?.deviceId);
    if (lease === undefined || record === undefined) throw new UnknownLeaseError(leaseId);
    return { lease, record };
  }

  async #execOnLease(
    exec: {
      readonly input: ExecInput;
      readonly lease: LeaseRecord;
      readonly ports: ExecPorts;
      readonly record: LeasedDeviceRecord;
      readonly run: ExecRun;
    },
    session: DispatchSession,
  ): Promise<{ readonly exitCode: number }> {
    const { input, lease, ports, record, run } = exec;
    const { files, passthrough, processRunner } = ports;
    // why: `hasTerminal: false` tells the driver its caller has no terminal: the command runs
    // here, with pipes and no pty (ADR 0005 §19c), so a driver may refuse something it allows
    // a local `simlock <tool>` invocation -- a bare `adb shell` would otherwise sit on those
    // pipes until `exec.timeoutMs` killed it. `platform` is the leased device's own.
    const grant = { grantedAt: lease.grantedAt, id: lease.id, platform: record.spec.platform };
    // why: ADR 0103 §7: the driver grants the simulator read access to this folder, so it is resolved (and created) before the command is built.
    const leaseFolder = await this.#folderOf(files, grant);
    const command = await passthrough.passthrough(input.tool, toDriverDevice(record), input.args, {
      hasTerminal: false,
      leaseFolder,
      platform: record.spec.platform,
    });
    // why: ADR 0094 §2: from here the command is resolved and about to run, so it counts as use for as long as it runs; a refused one never gets here.
    const endUse = this.options.leases.use.hold(lease.id);
    try {
      return await this.#runExec(
        {
          command,
          files,
          grant,
          input,
          processRunner,
          run,
        },
        session,
      );
    } finally {
      endUse();
    }
  }

  async #runExec(
    exec: {
      readonly command: PassthroughCommand;
      readonly files: Pick<LeaseFiles, "folderOf" | "openFile">;
      readonly grant: LeaseFilesGrant;
      readonly input: ExecInput;
      readonly processRunner: ProcessRunner;
      readonly run: ExecRun;
    },
    session: DispatchSession,
  ): Promise<{ readonly exitCode: number }> {
    const { command, files, grant, input, processRunner, run } = exec;
    const cwd = await this.#folderOf(files, grant);
    const file =
      input.stdinFile === undefined
        ? undefined
        : await this.#openStdinFile(files, grant, input.stdinFile);
    try {
      run.throwIfStopped(commandLine(input));
      const handle = spawnForExec(processRunner, command, input.output, session, {
        cwd,
        env: this.#envOf(command),
        ...(input.stdin === undefined ? {} : { input: input.stdin }),
        ...(file === undefined ? {} : { inputStream: file.read() }),
      });
      run.attach(handle);
      // why: Announced before the first chunk can arrive, because "it started" is what a transport
      // needs to decide its response shape on -- see `DispatchSession.onStarted`.
      session.onStarted?.();
      return {
        exitCode: await this.#awaitExec(handle, run, input),
      };
    } catch (error) {
      if (error instanceof ProcessSpawnError) {
        // why: Node reports no reason for a start that failed, so the folder is asked again: a lease that ended after `folderOf` made the working folder vanish (404), anything else is the spawn's own failure.
        await this.#folderOf(files, grant);
      }
      throw error;
    } finally {
      await file?.close();
    }
  }

  #envOf(command: PassthroughCommand): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.options.execEnv, ...command.env };
    for (const key of command.unsetEnv ?? []) {
      // why: the base comes from the daemon's environment, so a key it kept could re-aim the command.
      delete env[key];
    }
    return env;
  }

  async #folderOf(files: Pick<LeaseFiles, "folderOf">, grant: LeaseFilesGrant): Promise<string> {
    try {
      return await files.folderOf(grant);
    } catch (error) {
      if (error instanceof LeaseFilesError) {
        throw new DispatchError(error.code, error.message, error.details);
      }
      throw error;
    }
  }

  async #openStdinFile(
    files: Pick<LeaseFiles, "openFile">,
    grant: LeaseFilesGrant,
    name: string,
  ): Promise<LeaseFileView> {
    try {
      return await files.openFile(grant, name);
    } catch (error) {
      if (error instanceof LeaseFilesError) {
        throw new DispatchError(error.code, error.message, error.details);
      }
      // why: the file was listed and then deleted before the open, so it is gone, not a failure of the daemon.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DispatchError("UNKNOWN_FILE", `No file ${name} in this lease`, { name });
      }
      throw error;
    }
  }

  async #awaitExec(
    handle: StreamingProcessHandle,
    run: ExecRun,
    input: ExecInput,
  ): Promise<number> {
    const timeoutMs = this.options.config.exec.timeoutMs;
    const waited = handle.wait();
    // why: `inputFailed` only ever rejects, so the race below hears it as a value and never as a second way for the command to finish.
    const inputFailed = handle.inputFailed?.catch((error: unknown) => error);
    let timer: TimerHandle | undefined;
    const expired = new Promise<typeof EXEC_EXPIRED>((resolve) => {
      timer = this.options.clock.setTimer(timeoutMs, () => resolve(EXEC_EXPIRED));
    });
    try {
      // why: Raced rather than decided by a flag the timer sets: a command that exits in the same
      // turn the timer fires has *finished*, and reporting that as a timeout would blame the
      // limit for a command that met it. `Promise.race` settles on whichever actually
      // happened first, which is exactly the question.
      const outcome = await Promise.race([
        waited,
        expired,
        run.stopRequested.then(() => EXEC_STOPPED),
        ...(inputFailed === undefined ? [] : [inputFailed]),
      ]);
      if (!isStop(outcome)) return exitCodeOf(outcome as StreamingProcessResult);

      run.terminate();
      // why: Once the kill is issued, the timeout is the authoritative fact (ADR 0005 §19e) --
      // `waited` rejecting with `ExecOutputDeliveryStalledError` (a consumer that stopped
      // reading is *why* the command outran its timeout in the first place: the pause that
      // stops it finishing is the same pause that stalls delivery) is a consequence of the
      // timeout, not a competing answer to it. Swallowed here rather than left to reject
      // this `await` and skip the throw below.
      await waited.catch(() => undefined);
      throw this.#stoppedError(outcome, run, input);
    } finally {
      if (timer !== undefined) this.options.clock.cancel(timer);
    }
  }

  #stoppedError(outcome: ExecStopOutcome, run: ExecRun, input: ExecInput): DispatchError {
    if (outcome === EXEC_STOPPED) run.throwIfStopped(commandLine(input));
    if (outcome instanceof InputStreamFailedError && input.stdinFile !== undefined) {
      return new DispatchError(
        "STDIN_FILE_FAILED",
        `Reading ${input.stdinFile} failed after ${String(outcome.bytesWritten)} bytes; the command was stopped`,
        { bytesRead: outcome.bytesWritten, name: input.stdinFile },
      );
    }
    // why: `EXEC_TIMEOUT` rather than the exit code the kill produced: "we stopped it" and "it
    // failed" are different facts, and only the first tells a caller to raise the limit.
    return new DispatchError(
      "EXEC_TIMEOUT",
      `\`${commandLine(input)}\` exceeded exec.timeoutMs (${String(this.options.config.exec.timeoutMs)}ms) and was killed`,
    );
  }
}

/** why: everything that ends the race but the command itself; the command is then stopped. */
type ExecStopOutcome = typeof EXEC_EXPIRED | typeof EXEC_STOPPED | InputStreamFailedError;

function isStop(outcome: unknown): outcome is ExecStopOutcome {
  return (
    outcome === EXEC_EXPIRED ||
    outcome === EXEC_STOPPED ||
    outcome instanceof InputStreamFailedError
  );
}

function commandLine(input: ExecInput): string {
  return `${input.tool} ${input.args.join(" ")}`;
}

// why: `onChunk`'s result is returned, not fired and forgotten: whatever the transport hands back is what pauses the child until the chunk has actually gone somewhere (ADR 0005 §19e). The two spawns differ only in the chunk type the option names (ADR 0108).
function spawnForExec(
  processRunner: ProcessRunner,
  command: PassthroughCommand,
  output: "text" | "bytes" | undefined,
  session: DispatchSession,
  options: Pick<ProcessStreamOptions, "cwd" | "env" | "input" | "inputStream">,
): StreamingProcessHandle {
  return output === "bytes"
    ? processRunner.spawnStreaming(command.command, command.args, {
        ...options,
        output: "bytes",
        onChunk: (stream, chunk) => session.onOutput?.(stream, chunk),
      })
    : processRunner.spawnStreaming(command.command, command.args, {
        ...options,
        onChunk: (stream, chunk) => session.onOutput?.(stream, chunk),
      });
}
