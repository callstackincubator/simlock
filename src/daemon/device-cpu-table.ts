import type { ProcessRunner } from "../ports/process/index.js";
import { NodeProcessTable, type ProcessTable } from "../ports/supervision/index.js";

/** why: no table on Windows, where listing processes starts a PowerShell each time: core then builds no sampler and no device has figures. */
export function deviceCpuTable(
  platform: NodeJS.Platform,
  processRunner: ProcessRunner,
): ProcessTable | undefined {
  return platform === "win32" ? undefined : new NodeProcessTable({ platform, processRunner });
}
