import { basename, dirname } from "node:path";
// why: one separator on every host, so a recording names its files alike wherever it was made; Windows takes `/` too.
import { join } from "node:path/posix";

import type {
  BoundedRunOptions,
  ProcessHandle,
  ProcessResult,
  ProcessRunner,
  ProcessRunOptions,
  ProcessStreamOptions,
  StreamingProcessHandle,
} from "../ports/process/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";

export interface RecordedCall {
  readonly argv: readonly string[];
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr?: string;
  /** why: text files the call wrote that a driver later reads, by path; an AVD's `config.ini` is tool output as much as stdout is. */
  readonly files?: Readonly<Record<string, string>>;
}

/** why: one file per tool and version, so a tool update shows as a new file beside the old one. */
export interface ToolRecording {
  readonly tool: string;
  readonly version: string;
  readonly calls: readonly RecordedCall[];
}

type RecorderFilesystem = Pick<
  Filesystem,
  "exists" | "mkdirp" | "readFile" | "readdir" | "writeFileAtomic"
>;

export interface RecordingProcessRunnerOptions {
  readonly inner: ProcessRunner;
  readonly filesystem: RecorderFilesystem;
  readonly directory: string;
  /** why: names the files a call may have written that a driver reads; each one there when the call ends is kept. Absent: none are. */
  readonly written?: (
    command: string,
    args: readonly string[],
    options: ProcessRunOptions,
    filesystem: RecorderFilesystem,
  ) => Promise<readonly string[]>;
  /** why: text of this machine (a home folder, a device root) and the placeholder written in its place. */
  readonly scrub?: Readonly<Record<string, string>>;
}

const UNVERSIONED = "unversioned";

const VERSION_TIMEOUT_MS = 30_000;
// why: an emulator prints its whole boot log; a recording keeps the start, which holds every line a driver reads.
const MAX_RECORDED_CHARACTERS = 262_144;

interface VersionProbe {
  readonly command: (command: string) => string;
  readonly args: readonly string[];
  readonly read: (stdout: string) => string | undefined;
}

const sameCommand = (command: string): string => command;
const firstGroup =
  (pattern: RegExp) =>
  (stdout: string): string | undefined =>
    pattern.exec(stdout)?.[1];

const XCODE: VersionProbe = {
  args: ["-version"],
  command: () => "xcodebuild",
  read: (stdout) => {
    const match = /Xcode (\S+)[\s\S]*?Build version (\S+)/.exec(stdout);
    return match === null ? undefined : `${String(match[1])}-${String(match[2])}`;
  },
};

// why: avdmanager prints no version; sdkmanager beside it is the same package and does.
const COMMAND_LINE_TOOLS: VersionProbe = {
  args: ["--version"],
  command: (command) => join(dirname(command), "sdkmanager"),
  read: firstGroup(/^(\d\S*)/m),
};

const VERSION_PROBES: Readonly<Record<string, VersionProbe>> = {
  adb: { args: ["version"], command: sameCommand, read: firstGroup(/^Version (\S+)/m) },
  avdmanager: COMMAND_LINE_TOOLS,
  // why: the client's version: a call the engine never sees (a `--context` docker cannot find) is the client's own text.
  docker: {
    args: ["--version"],
    command: sameCommand,
    read: firstGroup(/Docker version ([^\s,]+)/),
  },
  emulator: {
    args: ["-version"],
    command: sameCommand,
    read: firstGroup(/emulator version (\S+)/),
  },
  sdkmanager: COMMAND_LINE_TOOLS,
  xcodebuild: XCODE,
  xcrun: XCODE,
};

/**
 * why: the `config.ini` files the Android driver reads back. `avdmanager` rewrites every AVD's in
 * `ANDROID_AVD_HOME`, not only the one it makes (#1048); an emulator may rewrite its own while it
 * runs (#1369). Each is kept as it is when the call ends.
 */
export async function avdConfigWritten(
  command: string,
  args: readonly string[],
  options: ProcessRunOptions,
  filesystem: Pick<Filesystem, "readdir">,
): Promise<readonly string[]> {
  const home = options.env?.["ANDROID_AVD_HOME"];
  if (home === undefined) return [];
  const tool = toolName(command);
  if (tool === "emulator" && args[0] === "-avd" && args[1] !== undefined) {
    return [join(home, `${args[1]}.avd`, "config.ini")];
  }
  if (tool !== "avdmanager") return [];
  return (await filesystem.readdir(home))
    .filter((entry) => entry.endsWith(".avd"))
    .sort()
    .map((entry) => join(home, entry, "config.ini"));
}

/** why: `/sdk/platform-tools/adb.exe` and `adb` are one tool. */
export function toolName(command: string): string {
  return basename(command.replaceAll("\\", "/"))
    .replace(/\.(?:exe|bat|cmd)$/i, "")
    .toLowerCase();
}

/**
 * why: Writes what each device tool really printed -- argv, exit code, stdout, stderr -- so a test
 * can replay it and a hand-written output can be held to it. Only `run` and `spawn` are recorded:
 * `spawnStreaming` carries a lease holder's own command, whose output is not the daemon's to keep.
 * The environment and the input are never written: either can hold a credential.
 */
export class RecordingProcessRunner implements ProcessRunner {
  readonly #options: RecordingProcessRunnerOptions;
  readonly #scrub: readonly (readonly [string, string])[];
  readonly #versions = new Map<string, Promise<string>>();
  readonly #calls = new Map<string, { readonly command: string; readonly calls: RecordedCall[] }>();
  readonly #pending = new Set<Promise<void>>();

  constructor(options: RecordingProcessRunnerOptions) {
    this.#options = options;
    this.#scrub = Object.entries(options.scrub ?? {})
      .filter(([text]) => text !== "")
      .sort(([left], [right]) => right.length - left.length);
  }

  async run(
    command: string,
    args: readonly string[],
    options: BoundedRunOptions,
  ): Promise<ProcessResult> {
    const result = await this.#options.inner.run(command, args, options);
    await this.#record(command, args, options, result);
    return result;
  }

  spawn(command: string, args: readonly string[], options?: ProcessRunOptions): ProcessHandle {
    const handle = this.#options.inner.spawn(command, args, options);
    // why: tracked only once the child ended, so `flush` waits on reading its files, never on a child that is still running.
    handle.wait().then(
      (result) => {
        const recorded = this.#record(command, args, options ?? {}, result);
        this.#pending.add(recorded);
        void recorded.finally(() => this.#pending.delete(recorded));
      },
      // why: a child that could not be waited on printed nothing to record; its caller sees the error.
      () => {},
    );
    return handle;
  }

  spawnStreaming(
    command: string,
    args: readonly string[],
    options: ProcessStreamOptions,
  ): StreamingProcessHandle {
    return this.#options.inner.spawnStreaming(command, args, options);
  }

  /**
   * why: writes every call recorded so far, a child still running at the next flush. A file there
   * already keeps its calls of argv this run did not make; this run's answers replace the rest, so
   * two runs writing one folder add to each other.
   */
  async flush(): Promise<readonly string[]> {
    await Promise.all(this.#pending);
    await this.#options.filesystem.mkdirp(this.#options.directory);
    const written: string[] = [];
    for (const [tool, { calls, command }] of this.#calls) {
      const version = await this.#versionOf(tool, command);
      const path = join(this.#options.directory, recordingFileName(tool, version));
      const recording: ToolRecording = { calls: await this.#merged(path, calls), tool, version };
      await this.#options.filesystem.writeFileAtomic(
        path,
        `${JSON.stringify(recording, null, 2)}\n`,
      );
      written.push(path);
    }
    return written;
  }

  async #merged(path: string, calls: readonly RecordedCall[]): Promise<readonly RecordedCall[]> {
    if (!(await this.#options.filesystem.exists(path))) return calls;
    const earlier = (JSON.parse(await this.#options.filesystem.readFile(path)) as ToolRecording)
      .calls;
    const made = new Set(calls.map((call) => JSON.stringify(call.argv)));
    return [...earlier.filter((call) => !made.has(JSON.stringify(call.argv))), ...calls];
  }

  async #record(
    command: string,
    args: readonly string[],
    options: ProcessRunOptions,
    result: ProcessResult,
  ): Promise<void> {
    const tool = toolName(command);
    const entry = this.#calls.get(tool) ?? { calls: [], command };
    this.#calls.set(tool, entry);
    const stderr = this.#clean(result.stderr);
    const files = await this.#filesWritten(command, args, options);
    const call: RecordedCall = {
      argv: args.map((argument) => this.#clean(argument)),
      code: result.code,
      stdout: this.#clean(result.stdout),
      ...(stderr === "" ? {} : { stderr }),
      ...(Object.keys(files).length === 0 ? {} : { files }),
    };
    // why: a readiness poll repeats one call with one answer many times; one copy says it all.
    const known = JSON.stringify(call);
    if (!entry.calls.some((existing) => JSON.stringify(existing) === known)) entry.calls.push(call);
  }

  async #filesWritten(
    command: string,
    args: readonly string[],
    options: ProcessRunOptions,
  ): Promise<Readonly<Record<string, string>>> {
    const files: Record<string, string> = {};
    const filesystem = this.#options.filesystem;
    for (const path of (await this.#options.written?.(command, args, options, filesystem)) ?? []) {
      if (await filesystem.exists(path)) {
        files[this.#clean(path)] = this.#clean(await filesystem.readFile(path));
      }
    }
    return files;
  }

  #clean(text: string): string {
    const scrubbed = this.#scrub.reduce(
      (current, [machineText, placeholder]) => current.replaceAll(machineText, placeholder),
      text,
    );
    return scrubbed.length <= MAX_RECORDED_CHARACTERS
      ? scrubbed
      : `${scrubbed.slice(0, MAX_RECORDED_CHARACTERS)}\n<cut by the recorder>\n`;
  }

  #versionOf(tool: string, command: string): Promise<string> {
    const known = this.#versions.get(tool);
    if (known !== undefined) return known;
    const version = this.#probe(tool, command);
    this.#versions.set(tool, version);
    return version;
  }

  async #probe(tool: string, command: string): Promise<string> {
    const probe = VERSION_PROBES[tool];
    if (probe === undefined) return UNVERSIONED;
    try {
      const result = await this.#options.inner.run(probe.command(command), probe.args, {
        timeoutMs: VERSION_TIMEOUT_MS,
      });
      return probe.read(result.stdout) ?? UNVERSIONED;
    } catch {
      // why: a tool that cannot say its version is still recorded, under no version.
      return UNVERSIONED;
    }
  }
}

function recordingFileName(tool: string, version: string): string {
  return `${`${tool}@${version}`.replaceAll(/[^A-Za-z0-9._@-]/g, "_")}.json`;
}
