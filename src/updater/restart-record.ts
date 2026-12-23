import { join } from "node:path";

import { z } from "zod";

import type { Filesystem } from "../ports/filesystem/index.js";
import { isUpdater, readIfThere, type UpdaterSupervisor } from "./updater-process.js";

export interface RestartRecordPorts {
  readonly filesystem: Filesystem;
  readonly supervisor: UpdaterSupervisor;
  readonly dataDirectory: string;
}

/** why: `live` is a restart still under way; one that is neither live nor `failed` crashed. A good restart leaves no record. */
export interface RestartRecord {
  readonly pid: number;
  readonly live: boolean;
  readonly failed?: string | undefined;
}

const RECORD_FILE = "restart.json";
const recordSchema = z.object({ pid: z.number().int().min(1), failed: z.string().optional() });

async function read({
  filesystem,
  dataDirectory,
}: Omit<RestartRecordPorts, "supervisor">): Promise<z.infer<typeof recordSchema> | undefined> {
  try {
    const contents = await readIfThere(filesystem, join(dataDirectory, RECORD_FILE));
    return contents === undefined ? undefined : recordSchema.safeParse(JSON.parse(contents)).data;
  } catch {
    return undefined;
  }
}

export async function readRestart(ports: RestartRecordPorts): Promise<RestartRecord | undefined> {
  const seen = await read(ports);
  if (seen === undefined) return undefined;
  if (seen.failed !== undefined) return { ...seen, live: false };
  if (await isUpdater(ports.supervisor, seen.pid)) return { ...seen, live: true };
  // why: a restart that ended between the read and the look at its pid has written its outcome by now, or the next one has written its own record.
  const last = await read(ports);
  if (last === undefined) return undefined;
  return { ...last, live: last.pid !== seen.pid && last.failed === undefined };
}

/** why: the record only tells a waiting command how the restart goes, so one that cannot be written never fails the restart. Another restart may have begun meanwhile; its record stays. */
export async function recordRestart(
  { filesystem, dataDirectory }: Omit<RestartRecordPorts, "supervisor">,
  pid: number,
  outcome: "running" | "done" | { readonly failed: string },
): Promise<void> {
  const path = join(dataDirectory, RECORD_FILE);
  try {
    if (outcome !== "running" && (await read({ filesystem, dataDirectory }))?.pid !== pid) return;
    if (outcome === "done") await filesystem.rm(path);
    else {
      const record = outcome === "running" ? { pid } : { pid, ...outcome };
      await filesystem.writeFileAtomic(path, JSON.stringify(record), { mode: 0o600 });
    }
  } catch {
    return;
  }
}
