/** why: ADR 0120 §5: the daemon log and `doctor` name the answer of a host GPU check, found usable or not. */
export interface HostGpuCheckedDiagnostic {
  readonly kind: "host-gpu-checked";
  readonly usable: boolean;
  readonly detail: string;
  readonly emulatorVersion: string;
  /** why: up to 10 lines of the emulator's log, only after a boot that exited or hung. */
  readonly output?: readonly string[];
}
