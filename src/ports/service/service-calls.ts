// why: what every service manager does alike around the system's own command.
import { dirname } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult } from "../process/index.js";
import { DATA_DIRECTORY_MODE } from "./paths.js";
import { ServiceFailedError } from "./service-restore.js";

export const SERVICE_CALL_TIMEOUT_MS = 10_000;

export function failure(command: string, args: readonly string[], result: ProcessResult): never {
  const commandLine = [command, ...args].join(" ");
  const reason = result.stderr.split("\n")[0] ?? "";
  throw new ServiceFailedError(`${commandLine} failed: ${reason}`);
}

function isExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

export async function ensureLog(filesystem: Filesystem, logPath: string): Promise<void> {
  // why: the log lives in the data directory, which a first install on a fresh machine creates.
  await filesystem.mkdirp(dirname(logPath), { mode: DATA_DIRECTORY_MODE });
  try {
    await filesystem.writeFileExclusive(logPath, "", { mode: 0o600 });
  } catch (error: unknown) {
    if (!isExistsError(error)) throw error;
  }
}

export function xmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
