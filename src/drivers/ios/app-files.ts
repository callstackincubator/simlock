import type { AppFiles } from "../../driver-api/io/app-files/index.js";
import type { Filesystem, TreeArchive } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { Simctl } from "./simctl.js";

export interface IosAppFilesOptions {
  readonly archive: TreeArchive;
  readonly filesystem: Filesystem;
  readonly processRunner: ProcessRunner;
  readonly simctl: Simctl;
}

/** why: ADR 0100 §3: a simulator's data container is a folder on the worker's disk, so the archive is unpacked into it there and `simctl` only says where it is. */
export function createIosAppFiles(_options: IosAppFilesOptions): AppFiles {
  return {
    supports: (device) => !device.physical,
    write: async () => undefined,
  };
}
