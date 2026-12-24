import type { ProcessResult } from "../../../../ports/process/index.js";
import { DriverCrashError } from "../../../../driver-api/index.js";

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

/** why: on API 26 adbd dies before it reports `reboot -p`'s exit status, so adb exits 255 with nothing printed though the emulator powers off (#2697); the exit wait that follows decides whether it did. */
export function endedByPowerOff({ code, stderr, stdout }: ProcessResult): boolean {
  return code === 255 && stderr === "" && stdout === "";
}
