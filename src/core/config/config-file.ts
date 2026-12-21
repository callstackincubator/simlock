import { dirname, basename, join } from "node:path";
import type { Filesystem } from "../../ports/filesystem/index.js";

export interface SaveConfigFileInput {
  readonly configPath: string;
  /** why: the text that was read, absent when there was no file. */
  readonly original: string | undefined;
  readonly file: unknown;
  /** why: whether the migrations changed anything, so the old file is kept first. */
  readonly carried: boolean;
  readonly version: string;
}

export interface SavedConfigFile {
  readonly backup?: { readonly path: string; readonly kept: boolean };
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/** why: ADR 0132 §5 and §6: the one writer of `config.json`. A link is followed and stays; the old text is kept first, once, beside the link, and a backup already there is the older file and is kept as it was. */
export async function saveConfigFile(
  filesystem: Filesystem,
  { configPath, original, file, carried, version }: SaveConfigFileInput,
): Promise<SavedConfigFile> {
  const target = await filesystem.realpath(configPath).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return configPath;
    throw error;
  });
  let backup: SavedConfigFile["backup"];
  if (carried && original !== undefined) {
    const path = join(dirname(configPath), `${basename(configPath)}.before-${version}`);
    let kept = false;
    try {
      await filesystem.writeFileExclusive(path, original, { mode: 0o600 });
    } catch (error: unknown) {
      if (!hasCode(error, "EEXIST")) throw error;
      kept = true;
    }
    backup = { path, kept };
  }
  // why: owner-only on every write: the file can hold `gateway.token`, and the atomic rename replaces a mode set by hand.
  try {
    await filesystem.writeFileAtomic(target, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  } catch (error: unknown) {
    // why: a write that fails leaves the file as it was, so the copy this call made would be the only change; one that was already there is the first update's, and stays.
    if (backup !== undefined && !backup.kept)
      await filesystem.rm(backup.path).catch(() => undefined);
    throw error;
  }
  return backup === undefined ? {} : { backup };
}
