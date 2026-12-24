// why: what every service manager does alike around the system's own command.
import { dirname } from "node:path";

import type { Clock } from "../clock/index.js";
import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult } from "../process/index.js";
import { DATA_DIRECTORY_MODE } from "./paths.js";
import { ServiceFailedError } from "./service-restore.js";

export const SERVICE_CALL_TIMEOUT_MS = 10_000;
const STOP_POLL_MS = 100;
const QUIET_WAIT_MS = 2_000;

/** why: `call` failed because something ended it, which is not its limit. */
export function wasInterrupted({ code, endedBy, signal }: ProcessResult): boolean {
  return code === null && signal !== undefined && endedBy === undefined;
}

/** why: a stop may take minutes, so a wait past the first seconds is told once, with its limit. */
export async function waitForStop(
  { clock, name, limitSeconds, onWait }: StopWait,
  runs: () => Promise<boolean>,
): Promise<void> {
  const began = clock.now();
  let told = false;
  while (await runs()) {
    const waited = clock.now() - began;
    if (waited >= limitSeconds * 1000) {
      throw new ServiceFailedError(`${name} did not stop within ${String(limitSeconds)} s`);
    }
    if (!told && waited >= QUIET_WAIT_MS) {
      told = true;
      onWait?.(`Waiting for ${name} to stop, for at most ${String(limitSeconds)} s.`);
    }
    await new Promise<void>((resolve) => clock.setTimer(STOP_POLL_MS, resolve));
  }
}

interface StopWait {
  readonly clock: Clock;
  readonly name: string;
  readonly limitSeconds: number;
  readonly onWait: ((line: string) => void) | undefined;
}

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
