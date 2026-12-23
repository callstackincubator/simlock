import { join } from "node:path";

import { z } from "zod";

import type { Clock } from "../ports/clock/index.js";
import type { DaemonRole } from "../ports/service/index.js";
import { isMissingPathError, type Filesystem } from "../ports/filesystem/index.js";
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

const lockSchema = z.object({
  pid: z.number().int().min(1),
  role: z.enum(["worker", "gateway"]),
  to: z.string(),
});

function parseLock(contents: string): LiveUpdater | undefined {
  try {
    return lockSchema.safeParse(JSON.parse(contents)).data;
  } catch {
    return undefined;
  }
}

interface Lock {
  /** why: `undefined` for no file. */
  readonly contents: string | undefined;
  readonly live: LiveUpdater | undefined;
}

/** why: the file of a crashed updater stays behind, so it counts only while its pid is an updater; a pid whose command line cannot be read may be one. */
async function readLock(ports: UpdaterLockPorts): Promise<Lock> {
  const contents = await readIfThere(ports.filesystem, join(ports.simlockHome, LOCK_FILE));
  const holder = contents === undefined ? undefined : parseLock(contents);
  if (holder === undefined || !ports.supervisor.isAlive(holder.pid)) {
    return { contents, live: undefined };
  }
  const line = await ports.supervisor.commandLine(holder.pid);
  const live = line === undefined || UPDATER_ENTRY.test(line) ? holder : undefined;
  return { contents, live };
}

async function readIfThere(filesystem: Filesystem, path: string): Promise<string | undefined> {
  try {
    return await filesystem.readFile(path);
  } catch (error: unknown) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export async function liveUpdater(ports: UpdaterLockPorts): Promise<LiveUpdater | undefined> {
  try {
    return (await readLock(ports)).live;
  } catch {
    return undefined;
  }
}

function pause(clock: Clock): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(POLL_MS, resolve);
  });
}

/** why: another updater may have replaced the stale file since it was judged. The rename takes exactly one file, so what was moved can be compared, and a live lock goes back. */
async function removeStale(
  filesystem: Filesystem,
  path: string,
  aside: string,
  judged: string,
): Promise<void> {
  try {
    await filesystem.rename(path, aside);
  } catch (error: unknown) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  if ((await filesystem.readFile(aside)) === judged) await filesystem.rm(aside);
  else await filesystem.rename(aside, path);
}

async function claimIfFree(
  filesystem: Filesystem,
  path: string,
  own: LiveUpdater,
  { contents: stale, live }: Lock,
): Promise<void> {
  if (live !== undefined) return;
  if (stale !== undefined) await removeStale(filesystem, path, `${path}.${String(own.pid)}`, stale);
  try {
    await filesystem.writeFileExclusive(path, JSON.stringify(own), { mode: 0o600 });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function cannotTake(path: string): never {
  throw new Error(`${path} could not be taken`);
}

/** why: a daemon started again during an install knows nothing of the updater still running, so the updaters themselves make sure only one installs. The worker and the gateway share one install, so they share the lock. Answers the updater that holds it. */
export async function takeUpdaterLock(
  ports: UpdaterLockPorts & { readonly clock: Clock; readonly pid: number },
  own: LiveUpdater,
): Promise<LiveUpdater | undefined> {
  const { clock, filesystem, simlockHome } = ports;
  const path = join(simlockHome, LOCK_FILE);
  const deadline = clock.now() + ENDING_LIMIT_MS;
  let waitedFor: LiveUpdater | undefined;
  let lastTry = false;
  for (;;) {
    const { contents, live } = await readLock(ports);
    if (live !== undefined && live.pid !== own.pid) waitedFor = live;
    // why: the daemon that asked is gone, replaced by the other updater or stopped by the user, and with it the version to update from and roll back to.
    if (waitedFor !== undefined && !ports.supervisor.isAlive(ports.pid)) {
      await releaseUpdaterLock(ports, own.pid);
      return waitedFor;
    }
    // why: taken only when it is still there a poll later: another updater that judged the stale file may have moved this one aside meanwhile.
    if (contents === JSON.stringify(own)) return undefined;
    if (live !== undefined && clock.now() >= deadline) return live;
    if (lastTry) cannotTake(path);
    // why: a lock that comes free just before the limit is still tried once.
    lastTry = clock.now() >= deadline;
    await claimIfFree(filesystem, path, own, { contents, live });
    await pause(clock);
  }
}

export async function releaseUpdaterLock(ports: UpdaterLockPorts, pid: number): Promise<void> {
  const path = join(ports.simlockHome, LOCK_FILE);
  const contents = await readIfThere(ports.filesystem, path);
  if (contents !== undefined && parseLock(contents)?.pid === pid) await ports.filesystem.rm(path);
}
