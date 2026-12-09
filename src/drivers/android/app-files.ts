import { AppFilesError, type AppFiles } from "../../driver-api/io/app-files/index.js";
import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver-api/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { ProcessResult } from "../../ports/process/index.js";

type AndroidDevice = VirtualDriverDevice | PhysicalDriverDevice;

export interface AndroidAppFilesOptions {
  readonly filesystem: Filesystem;
  readonly runAdb: (
    device: AndroidDevice,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<ProcessResult>;
}

// why: a world-traversable folder the shell may write and an app may read; the app's own data is reached only through `run-as`.
const FOLDER = "/data/local/tmp/simlock-app-files";
const STEP_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 300_000;
// why: an empty tar is two 512-byte blocks of zeros; there is nothing to push or extract.
const EMPTY_TAR_BYTES = 1024;
const MESSAGE_LENGTH = 200;

// why: adb joins its words into one string for the device's shell, so a value that reaches it is quoted for that shell.
function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** why: ADR 0100 §4: the archive goes to the device with `adb push` and is unpacked by `tar` running as the app (`run-as`), so no file travels through `adb shell` and no device state outside the app's own folder changes. */
export function createAndroidAppFiles(options: AndroidAppFilesOptions): AppFiles {
  // why: the shared folder holds one copy at a time, so copies on one device run one after another.
  const queues = new Map<string, Promise<unknown>>();

  const step = async (
    device: AndroidDevice,
    signal: AbortSignal | undefined,
    args: readonly string[],
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<ProcessResult> => {
    const result = await options.runAdb(device, args, timeoutMs, signal);
    if (result.endedBy === "aborted" && signal !== undefined) throw signal.reason;
    return result;
  };

  const requireOk = (result: ProcessResult, what: string): void => {
    if (result.code === 0 && result.endedBy === undefined) return;
    const said = result.stderr.trim() === "" ? result.stdout.trim() : result.stderr.trim();
    const detail = result.endedBy === "timeout" ? "timed out" : said;
    throw new AppFilesError("APP_FILES_FAILED", `${what}: ${detail}`.slice(0, MESSAGE_LENGTH));
  };

  const copy = async (
    device: AndroidDevice,
    request: { readonly app: string; readonly to: string; readonly archive: string },
    signal: AbortSignal,
  ): Promise<void> => {
    const { app, archive, to } = request;
    const probe = await step(device, signal, ["shell", "run-as", app, "sh", "-c", ":"]);
    const said = `${probe.stderr}${probe.stdout}`;
    if (probe.code !== 0 && /unknown package|not installed/i.test(said)) {
      throw new AppFilesError("UNKNOWN_APP", `${app} is not installed`);
    }
    requireOk(probe, "run-as");
    if ((await options.filesystem.stat(archive)).size <= EMPTY_TAR_BYTES) return;
    const remote = `${FOLDER}/archive.tar`;
    try {
      requireOk(
        await step(device, signal, [
          "shell",
          `rm -rf ${quote(FOLDER)} && mkdir -p ${quote(FOLDER)} && chmod 755 ${quote(FOLDER)}`,
        ]),
        "preparing the device folder",
      );
      requireOk(await step(device, signal, ["push", archive, remote], PUSH_TIMEOUT_MS), "adb push");
      requireOk(await step(device, signal, ["shell", "chmod", "644", remote]), "chmod");
      const script = `mkdir -p ${quote(to)} && cd ${quote(to)} && tar -x -f ${quote(remote)}`;
      requireOk(
        await step(device, signal, ["shell", "run-as", app, "sh", "-c", quote(script)]),
        "tar",
      );
    } finally {
      // why: the folder is removed whether the copy succeeded, failed or was aborted, and its own failure must not hide the copy's.
      await options
        .runAdb(device, ["shell", `rm -rf ${quote(FOLDER)}`], STEP_TIMEOUT_MS)
        .catch(() => undefined);
    }
  };

  return {
    supports: () => true,
    write: async (device, request, signal) => {
      const key = device.deviceId;
      const turn = (queues.get(key) ?? Promise.resolve()).catch(() => undefined);
      const mine = turn.then(() => copy(device, request, signal));
      const tail = mine.catch(() => undefined);
      queues.set(key, tail);
      try {
        await mine;
      } finally {
        if (queues.get(key) === tail) queues.delete(key);
      }
    },
  };
}
