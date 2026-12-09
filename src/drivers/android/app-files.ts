import type { AppFiles } from "../../driver-api/io/app-files/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessResult } from "../../ports/process/index.js";
import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver-api/index.js";

export interface AndroidAppFilesOptions {
  readonly filesystem: Filesystem;
  readonly runAdb: (
    device: VirtualDriverDevice | PhysicalDriverDevice,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<ProcessResult>;
}

export function createAndroidAppFiles(_options: AndroidAppFilesOptions): AppFiles {
  return { supports: () => true, write: async () => undefined };
}
