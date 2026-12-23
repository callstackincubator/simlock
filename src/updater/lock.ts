import { join } from "node:path";

import type { Clock } from "../ports/clock/index.js";
import type { DaemonRole } from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";

export interface LiveUpdater {
  readonly pid: number;
  readonly role: DaemonRole;
  readonly to: string;
}

export interface UpdaterLockPorts {
  readonly filesystem: Filesystem;
  readonly supervisor: Pick<ProcessSupervisor, "isAlive" | "commandLine">;
  readonly simlockHome: string;
}

const LOCK_FILE = "updater.json";
const UPDATER_ENTRY = /[\\/]updater[\\/]main\.js(?: |$)/;
const POLL_MS = 500;
/** why: a daemon runs the new version a moment before its updater has ended, and an update asked for right then must not fail. */
const ENDING_LIMIT_MS = 10_000;

function parseLock(contents: string): LiveUpdater | undefined {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { pid, role, to } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return undefined;
  if ((role !== "worker" && role !== "gateway") || typeof to !== "string") return undefined;
  return { pid, role, to };
}

/** why: the file of a crashed updater stays behind, so it counts only while its pid is an updater; a pid whose command line cannot be read may be one. */
export async function liveUpdater(ports: UpdaterLockPorts): Promise<LiveUpdater | undefined> {
  const contents = await ports.filesystem
    .readFile(join(ports.simlockHome, LOCK_FILE))
    .catch(() => undefined);
  const holder = contents === undefined ? undefined : parseLock(contents);
  if (holder === undefined || !ports.supervisor.isAlive(holder.pid)) return undefined;
  const line = await ports.supervisor.commandLine(holder.pid);
  return line === undefined || UPDATER_ENTRY.test(line) ? holder : undefined;
}

/** why: a daemon started again during an install knows nothing of the updater still running, so the updaters themselves make sure only one installs. The worker and the gateway share one install, so they share the lock. Answers the updater that holds it. */
export async function takeUpdaterLock(
  ports: UpdaterLockPorts & { readonly clock: Clock },
  own: LiveUpdater,
): Promise<LiveUpdater | undefined> {
  const { clock, filesystem, simlockHome } = ports;
  const path = join(simlockHome, LOCK_FILE);
  const deadline = clock.now() + ENDING_LIMIT_MS;
  for (;;) {
    const holder = await liveUpdater(ports);
    if (holder === undefined) {
      await filesystem.rm(path);
      try {
        await filesystem.writeFileExclusive(path, JSON.stringify(own), { mode: 0o600 });
        return undefined;
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } else if (clock.now() >= deadline) {
      return holder;
    }
    await new Promise<void>((resolve) => {
      clock.setTimer(POLL_MS, resolve);
    });
  }
}

export async function releaseUpdaterLock(
  ports: Pick<UpdaterLockPorts, "filesystem" | "simlockHome">,
): Promise<void> {
  await ports.filesystem.rm(join(ports.simlockHome, LOCK_FILE));
}
