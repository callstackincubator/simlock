import { BootTimeoutError, DriverCrashError } from "../../driver-api/index.js";

/** why: ADR 0120 §5: an emulator that exited before it booted, with what it left in its log, which the host GPU trial quotes. */
export class EmulatorExitedError extends DriverCrashError {
  constructor(
    message: string,
    readonly termination: string,
    readonly logLines: readonly string[],
  ) {
    super(message);
  }
}

/** why: ADR 0120 §5: a boot that ran out of time, with the last lines of the emulator's log. */
export class EmulatorBootTimeoutError extends BootTimeoutError {
  constructor(
    deviceId: string,
    reason: string,
    readonly logLines: readonly string[],
  ) {
    super(deviceId, reason);
  }
}
