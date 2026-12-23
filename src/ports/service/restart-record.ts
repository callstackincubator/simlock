import { join } from "node:path";

import type { Filesystem } from "../filesystem/index.js";

const PREFIX = "restart-";
const RECORD_NAME = /^restart-(\d+)$/;
const STOP_ASKED = "stop";

/** why: a running updater keeps one file named after its own pid in its daemon's folder, because nothing listens while it waits to start the daemon again and a `daemon stop` then has no one else to tell. */
export function restartRecordPath(dataDirectory: string, updaterPid: number): string {
  return join(dataDirectory, `${PREFIX}${String(updaterPid)}`);
}

export async function stopAsked(filesystem: Filesystem, recordPath: string): Promise<boolean> {
  try {
    return (await filesystem.readFile(recordPath)) === STOP_ASKED;
  } catch {
    return false;
  }
}

/** why: tells every running updater of this folder to start no daemon, and answers whether any is left, so the caller knows one may still come up. The record of an updater that was killed is removed. */
export async function askUpdatersToStop(options: {
  readonly filesystem: Filesystem;
  readonly dataDirectory: string;
  readonly isAlive: (pid: number) => boolean;
}): Promise<boolean> {
  const { filesystem, dataDirectory, isAlive } = options;
  const names = await filesystem.readdir(dataDirectory).catch((): string[] => []);
  let running = false;
  for (const name of names) {
    const pid = Number(RECORD_NAME.exec(name)?.[1]);
    if (Number.isNaN(pid)) continue;
    const path = restartRecordPath(dataDirectory, pid);
    if (isAlive(pid)) {
      running = true;
      if (!(await stopAsked(filesystem, path))) {
        await filesystem.writeFileInPlace(path, STOP_ASKED, { mode: 0o600 });
      }
    } else {
      await filesystem.rm(path);
    }
  }
  return running;
}
