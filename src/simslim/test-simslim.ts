import { readFileSync } from "node:fs";
import { posix } from "node:path";

import { type Clock, FakeClock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import {
  type ProcessHandle,
  type ProcessResult,
  type ProcessRunner,
  ProcessSpawnError,
  type StreamingProcessHandle,
} from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { readCategories } from "./answers.js";
import type { SimslimSettings } from "./lists.js";
import { parseSettings, renderSettings } from "./settings-file.js";
import { type Simslim, startSimslim } from "./simslim.js";

const recorded = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

/** why: what the shipped program (0.18.0-simlock.1, arm64) printed for each start-up call and for a `verify` that could not look. */
export const RECORDED = {
  doctorList: recorded("doctor-list.json"),
  profiles: recorded("profiles.json"),
  verifyError: recorded("verify-error.txt"),
  version: recorded("version.txt"),
} as const;

export const SIMSLIM_PROGRAM = "/opt/simlock/vendor/simslim/simslim-darwin-arm64";

const CATEGORIES = readCategories(RECORDED.profiles)!;

/** why: the names of simslim's categories, for a test's `ios.slim.except`. */
export const SLIM_CATEGORY_NAMES = CATEGORIES.map((category) => category.name);

export function slimServicesOf(category: string): readonly string[] {
  return CATEGORIES.find(({ name }) => name === category)?.labels ?? [];
}

/** why: the `ios.slim.except` of a worker that slims these categories only. */
export function exceptAllBut(...slimmed: readonly string[]): readonly string[] {
  return SLIM_CATEGORY_NAMES.filter((name) => !slimmed.includes(name));
}

const printed = (stdout: string): ProcessResult => ({ code: 0, stderr: "", stdout });

const failed = (why: string): ProcessResult => ({
  code: 1,
  stderr: `simslim: ${why}\n`,
  stdout: "",
});

/** why: as the real runner answers for a child past `maxStdoutBytes`. */
const OVER_THE_LIMIT: ProcessResult = {
  code: null,
  endedBy: "output-limit",
  signal: "SIGKILL",
  stderr: "",
  stdout: "",
};

/** why: `SIMSLIM_PROGRAM`, or the one a daemon under test names in its own package. */
export function isSimslim(command: string): boolean {
  return /[\\/]vendor[\\/]simslim[\\/]simslim-darwin-(arm64|amd64)$/.test(command);
}

type Command = "version" | "profiles" | "doctor" | "on" | "verify";

/** why: how one command misbehaves: a result is what it ends with, which for `on` comes after its write; `no-op` exits 0 and changes nothing, `not-executable` never starts, `endless` prints until its reader ends it. */
export type Fault = ProcessResult | "endless" | "hangs" | "no-op" | "not-executable";

/**
 * why: the shipped program as far as Simlock runs it: its lists are recorded from it, `on` writes the
 * simulator's settings file as its `disabled_store.go` does, and `verify` compares that file with
 * the lists it is given and prints as its `cmdVerify` does. Each refuses a simulator in the wrong
 * state in the words of `EnableSlimNoBoot` and `VerifyProfile`. A test breaks one command with `faults`,
 * or changes the settings file itself, as an iOS that ignores an entry would.
 */
export class FakeSimslim implements ProcessRunner {
  readonly calls: { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }[] = [];
  readonly faults: Partial<Record<Command, Fault>> = {};
  /** why: called with a simulator's id after `on`, for a test that notes the order or changes the file before the check. */
  onWritten: ((udid: string) => void | Promise<void>) | undefined;

  /** why: what `simctl list` would tell the program of a simulator; without it, or for a simulator it does not know, both commands go on, since a test of simslim alone has no simulator. */
  stateOf: ((udid: string) => "Booted" | "Shutdown" | undefined) | undefined;
  readonly #hung = new Set<ProcessHandle>();

  constructor(private readonly filesystem: Filesystem) {}

  /** why: the processes nobody has ended yet. */
  get running(): number {
    return this.#hung.size;
  }

  static settingsFile(udid: string): string {
    return `/private/var/tmp/com.apple.CoreSimulator.SimDevice.${udid}/disabled.plist`;
  }

  /** why: the calls that touched a simulator, without the start-up ones. */
  get simulatorCalls(): readonly (readonly string[])[] {
    return this.calls
      .map(({ args }) => args)
      .filter((args) => args.includes("on") || args.includes("verify"));
  }

  async services(udid: string): Promise<ReadonlyMap<string, boolean>> {
    const file = FakeSimslim.settingsFile(udid);
    if (!(await this.filesystem.exists(file))) return new Map();
    return parseSettings(await this.filesystem.readFile(file))!;
  }

  async setServices(udid: string, services: Readonly<Record<string, boolean>>): Promise<void> {
    const file = FakeSimslim.settingsFile(udid);
    await this.filesystem.mkdirp(posix.dirname(file));
    await this.filesystem.writeFileAtomic(
      file,
      renderSettings(new Map([...(await this.services(udid)), ...Object.entries(services)])),
    );
  }

  run(
    command: string,
    args: readonly string[],
    options: Parameters<ProcessRunner["run"]>[2],
  ): Promise<ProcessResult> {
    return this.spawn(command, args, options).wait();
  }

  spawn(
    command: string,
    args: readonly string[],
    options: Parameters<ProcessRunner["spawn"]>[2] = {},
  ): ProcessHandle {
    if (!isSimslim(command)) throw new Error(`not simslim: ${command}`);
    this.calls.push({ args: [...args], env: options.env ?? {} });
    const own = args[0] === "--set" ? args.slice(2) : args;
    const name = own[0] as Command;
    const fault = this.faults[name];
    if (fault === "not-executable") throw new ProcessSpawnError(command, args);
    const hangs =
      fault === "hangs" || (fault === "endless" && options.maxStdoutBytes === undefined);
    const scripted = new ScriptedProcessRunner([{ hangs, match: { args: [...args], command } }]);
    const handle = scripted.spawn(command, args, options);
    if (hangs) {
      this.#hung.add(handle);
      void handle.wait().then(() => this.#hung.delete(handle));
      return handle;
    }
    const answer =
      fault === "endless" ? Promise.resolve(OVER_THE_LIMIT) : this.#answer(name, own, fault);
    return {
      kill: (signal) => handle.kill(signal),
      pid: handle.pid,
      stderr: handle.stderr,
      stdout: handle.stdout,
      unref: () => handle.unref(),
      wait: () => answer,
    };
  }

  spawnStreaming(): StreamingProcessHandle {
    throw new Error("simslim is never streamed");
  }

  async #answer(
    name: Command,
    args: readonly string[],
    fault: Exclude<Fault, "endless" | "hangs" | "not-executable"> | undefined,
  ): Promise<ProcessResult> {
    if (name === "on") return this.#on(args, fault);
    if (typeof fault === "object") return fault;
    switch (name) {
      case "version":
        return printed(RECORDED.version);
      case "profiles":
        return printed(RECORDED.profiles);
      case "doctor":
        return printed(RECORDED.doctorList);
      case "verify":
        return this.#verify(args);
    }
  }

  async #on(
    args: readonly string[],
    fault: ProcessResult | "no-op" | undefined,
  ): Promise<ProcessResult> {
    const udid = args[1]!;
    const state = this.stateOf?.(udid) ?? "Shutdown";
    if (state !== "Shutdown") {
      return failed(`simulator must be shut down to be slimmed without a boot (it is ${state})`);
    }
    if (fault !== "no-op") {
      const off = desiredOff(args);
      const entries = [...managed].map((label) => [label, off.has(label)] as const);
      await this.setServices(udid, Object.fromEntries(entries));
    }
    await this.onWritten?.(udid);
    return typeof fault === "object"
      ? fault
      : printed(
          "Done. The simulator is still shut down; its next boot comes up slim. `simslim verify` confirms it once booted.\n",
        );
  }

  async #verify(args: readonly string[]): Promise<ProcessResult> {
    const udid = args[1]!;
    const state = this.stateOf?.(udid) ?? "Booted";
    return state === "Booted"
      ? this.#compare(udid, desiredOff(args))
      : failed(`simulator must be booted to read its state (it is ${state})`);
  }

  async #compare(udid: string, desired: ReadonlySet<string>): Promise<ProcessResult> {
    const services = await this.services(udid);
    const missing = [...desired].filter((label) => services.get(label) !== true).sort();
    const extra = [...managed]
      .filter((label) => services.get(label) === true && !desired.has(label))
      .sort();
    const ok = missing.length + extra.length === 0;
    const answer = {
      udid,
      ok,
      ...(missing.length === 0 ? {} : { missing }),
      ...(extra.length === 0 ? {} : { extra }),
    };
    return { code: ok ? 0 : 1, stderr: "", stdout: `${JSON.stringify(answer, null, 2)}\n` };
  }
}

const managed = new Set(CATEGORIES.flatMap(({ alwaysOn, labels }) => [...labels, ...alwaysOn]));

function listAfter(args: readonly string[], flag: string): readonly string[] {
  const at = args.indexOf(flag);
  return at === -1 ? [] : args[at + 1]!.split(",");
}

/** why: `Profile.Desired` of simslim: every service it can turn off, without those of a category left on or kept by name. */
function desiredOff(args: readonly string[]): ReadonlySet<string> {
  const except = listAfter(args, "--except");
  const unknown = except.find((name) => !SLIM_CATEGORY_NAMES.includes(name));
  if (unknown !== undefined) throw new Error(`simslim refuses the whole call for "${unknown}"`);
  const off = new Set(CATEGORIES.flatMap((category) => category.labels));
  for (const label of [...except.flatMap(slimServicesOf), ...listAfter(args, "--keep")]) {
    off.delete(label);
  }
  return off;
}

interface SimslimRig {
  readonly program: FakeSimslim;
  readonly simslim: Simslim;
}

export interface SimslimRigOptions {
  readonly clock?: Clock;
  readonly deviceSet?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly faults?: Partial<Record<Command, Fault>>;
  readonly filesystem?: Filesystem;
  /** why: `true` for a package without the program. */
  readonly missing?: boolean;
  readonly settings?: SimslimSettings;
}

/** why: a started simslim over the fake program, for a module that is handed one. */
export async function startFakeSimslim(options: SimslimRigOptions = {}): Promise<SimslimRig> {
  const rig = fakeSimslim(options);
  await rig.simslim.ready;
  return rig;
}

/** why: the same, for a test that watches it start. */
export function fakeSimslim(options: SimslimRigOptions = {}): SimslimRig {
  const filesystem = options.filesystem ?? new MemoryFilesystem();
  const program = new FakeSimslim(filesystem);
  Object.assign(program.faults, options.faults);
  const simslim = startSimslim({
    clock: options.clock ?? new FakeClock(),
    deviceSet: options.deviceSet,
    environment: options.environment ?? {},
    filesystem: options.missing === true ? filesystem : withProgram(filesystem),
    logger: new NoopLogger(),
    processRunner: program,
    program: SIMSLIM_PROGRAM,
    settings: options.settings ?? {},
  });
  return { program, simslim };
}

/** why: the program is in the package, not in the filesystem a test gives, whose files and writes it counts. */
function withProgram(filesystem: Filesystem): Filesystem {
  return new Proxy(filesystem, {
    get(target, name) {
      if (name === "exists") {
        return async (path: string) => path === SIMSLIM_PROGRAM || (await target.exists(path));
      }
      const member: unknown = Reflect.get(target, name, target);
      return typeof member === "function" ? (member.bind(target) as unknown) : member;
    },
  });
}
