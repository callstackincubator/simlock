import { isAbsolute, join, relative, sep } from "node:path";

import { AppFilesError, type AppFiles } from "../../driver-api/io/app-files/index.js";
import type { Filesystem, TreeArchive } from "../../ports/filesystem/index.js";
import { TreeEntryError, TreeFormatError } from "../../ports/filesystem/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { errorMessage } from "../../shared/error-message/index.js";
import { iosDriverData } from "./simulator-data.js";
import type { Simctl } from "./simctl.js";

const STEP_TIMEOUT_MS = 30_000;
const MESSAGE_LENGTH = 200;

export interface IosAppFilesOptions {
  readonly archive: TreeArchive;
  readonly filesystem: Filesystem;
  readonly processRunner: ProcessRunner;
  readonly simctl: Simctl;
}

/** why: ADR 0100 §3: a simulator's data container is a folder on the worker's disk, so the archive is unpacked into it there and `simctl` only says where it is. */
export function createIosAppFiles(options: IosAppFilesOptions): AppFiles {
  const { archive, filesystem, processRunner, simctl } = options;

  const containerOf = async (udid: string, app: string, signal: AbortSignal): Promise<string> => {
    const result = await processRunner.run(
      "xcrun",
      simctl.scopedArgv(["get_app_container", udid, app, "data"]),
      { signal, timeoutMs: STEP_TIMEOUT_MS },
    );
    if (result.endedBy === "aborted") throw signal.reason;
    if (result.endedBy === "timeout") {
      throw new AppFilesError(
        "APP_FILES_FAILED",
        `simctl get_app_container timed out after ${String(STEP_TIMEOUT_MS / 1000)} s`,
      );
    }
    const printed = result.stdout.trim();
    // why: `simctl` exits 2 for an unknown app and prints `(null)` with exit 0 for a system app, which holds no container Simlock may write to.
    if (result.code === 2 || (result.code === 0 && !printed.startsWith("/"))) {
      throw new AppFilesError("UNKNOWN_APP", `${app} is not installed`);
    }
    if (result.code !== 0) {
      const said = result.stderr.trim() === "" ? result.stdout.trim() : result.stderr.trim();
      throw new AppFilesError("APP_FILES_FAILED", said.slice(0, MESSAGE_LENGTH));
    }
    return printed;
  };

  // why: a link in the path that leads out of the container would make the copy write into another app or the host; each prefix that exists is resolved before anything is written.
  const requireInside = async (container: string, to: string): Promise<void> => {
    const root = await filesystem.realpath(container);
    let current = container;
    for (const segment of to === "." ? [] : to.split("/")) {
      current = join(current, segment);
      let real: string;
      try {
        real = await filesystem.realpath(current);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const inside = relative(root, real);
      if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw new AppFilesError("BAD_REQUEST", `${to} is not a path inside the app's container`);
      }
    }
  };

  return {
    read: async (device, request, signal) => {
      const container = await containerOf(iosDriverData(device).udid, request.app, signal);
      await requireInside(container, request.from);
      const source = join(container, request.from);
      const found = await filesystem.lstat(source).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (found === undefined) {
        throw new AppFilesError("UNKNOWN_FILE", `No ${request.from} in ${request.app}`);
      }
      // why: the size is told as the bytes pass, so a caller's limit stops the copy before the whole archive is on the disk.
      let total = 0;
      const counted = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          request.onBytes(total);
          controller.enqueue(chunk);
        },
      });
      try {
        await filesystem.writeFileStream(
          request.archive,
          archive.pack(source, { links: "skip", top: true }).pipeThrough(counted),
          { mode: 0o600 },
        );
      } catch (error: unknown) {
        if (error instanceof TreeEntryError) {
          throw new AppFilesError("APP_FILES_FAILED", errorMessage(error));
        }
        throw error;
      }
    },
    supports: (device) => !device.physical,
    write: async (device, request, signal) => {
      const container = await containerOf(iosDriverData(device).udid, request.app, signal);
      await requireInside(container, request.to);
      const target = request.to === "." ? container : join(container, request.to);
      await filesystem.mkdirp(target);
      const file = await filesystem.openFile(request.archive);
      try {
        await archive.unpack(target, file.read(), {
          links: "skip",
          replace: true,
          signal,
          strip: 0,
        });
      } catch (error: unknown) {
        if (error instanceof TreeEntryError || error instanceof TreeFormatError) {
          throw new AppFilesError("APP_FILES_FAILED", errorMessage(error));
        }
        throw error;
      } finally {
        await file.close();
      }
    },
  };
}
