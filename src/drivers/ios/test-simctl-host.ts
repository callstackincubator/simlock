import { readFileSync } from "node:fs";
import { join } from "node:path";

import { FakeClock } from "../../ports/clock/index.js";
import { type Filesystem, MemoryFilesystem } from "../../ports/filesystem/index.js";
import type { ProcessHandle, ProcessResult, ProcessRunner } from "../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import type { IosDriverOptions } from "./index.js";
import { memorySourceDatabase } from "./test-sources.js";
import { deviceRoot, instanceId } from "./test-slim.js";

const catalog = readFileSync(
  new URL("./backends/simctl/fixtures/simctl-list.json", import.meta.url),
  "utf8",
);

const RUNTIME_ID = "com.apple.CoreSimulator.SimRuntime.iOS-26-5";

interface Simulator {
  readonly name: string;
  readonly runtimeId: string;
  readonly set: string;
  booted: boolean;
}

/** why: a Mac that keeps its simulators, as `simctl` does: what is created, booted, cloned or deleted is what the next listing says, so a test can walk a device's whole life with no script of calls. */
export class SimctlHost implements ProcessRunner {
  readonly calls: string[][] = [];
  readonly #filesystem: Filesystem;
  readonly #simulators = new Map<string, Simulator>();
  #made = 0;

  readonly #xcodeSet: string;

  /** why: `xcodeSet` is the folder of a simulator made without `--set`; as given, the one of a driver told of no `coreSimulatorRoot`. */
  constructor(filesystem: Filesystem, xcodeSet = "Devices") {
    this.#filesystem = filesystem;
    this.#xcodeSet = xcodeSet;
  }

  stateOf(udid: string): "Booted" | "Shutdown" | undefined {
    const simulator = this.#simulators.get(udid);
    return simulator === undefined ? undefined : simulator.booted ? "Booted" : "Shutdown";
  }

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    this.calls.push([command, ...args]);
    // why: DeviceHub's preferences under Xcode's own set, whose clipboard sync reads back as off.
    if (command === "defaults" || command === "/usr/libexec/PlistBuddy") return done("false\n");
    if (command !== "xcrun" || args[0] !== "simctl") {
      throw new Error(`the host has no answer for: ${command} ${args.join(" ")}`);
    }
    const scoped = args[1] === "--set";
    return this.#simctl(scoped ? args[2]! : this.#xcodeSet, scoped ? args.slice(3) : args.slice(1));
  }

  spawn(command: string, args: readonly string[]): ProcessHandle {
    const answer = this.run(command, args);
    const handle = new ScriptedProcessRunner([{ match: { args: [...args], command } }]).spawn(
      command,
      args,
    );
    return {
      kill: (signal) => handle.kill(signal),
      pid: handle.pid,
      stderr: handle.stderr,
      stdout: handle.stdout,
      unref: () => handle.unref(),
      wait: () => answer,
    };
  }

  spawnStreaming(command: string, args: readonly string[]): never {
    throw new Error(`the host streams no process: ${command} ${args.join(" ")}`);
  }

  async #simctl(set: string, args: readonly string[]): Promise<ProcessResult> {
    const [verb = "", first = ""] = args;
    if (verb === "list") return done(args.includes("devices") ? this.#devices(set) : catalog);
    if (verb === "runtime" && first === "list") return done(RUNTIME_IMAGES);
    if (verb === "create") return this.#create(set, first, args[2] ?? RUNTIME_ID);
    const simulator = this.#simulators.get(first);
    if (simulator?.set !== set) return failed(`Invalid device: ${first}`);
    return this.#onSimulator(verb, first, simulator, args);
  }

  async #onSimulator(
    verb: string,
    udid: string,
    simulator: Simulator,
    args: readonly string[],
  ): Promise<ProcessResult> {
    switch (verb) {
      case "clone":
        return this.#create(args[3] ?? simulator.set, args[2] ?? "", simulator.runtimeId);
      case "boot":
        simulator.booted = true;
        await this.#firstBoot(join(simulator.set, udid));
        return done("");
      case "shutdown":
        return shutDown(simulator);
      case "delete":
        this.#simulators.delete(udid);
        await this.#filesystem.rm(join(simulator.set, udid));
        return done("");
      default:
        if (READY_VERBS.has(verb)) return done("");
        throw new Error(`the host has no answer for: simctl ${args.join(" ")}`);
    }
  }

  async #create(set: string, name: string, runtimeId: string): Promise<ProcessResult> {
    this.#made += 1;
    const udid = `00000000-0000-0000-0000-${String(this.#made).padStart(12, "0")}`;
    this.#simulators.set(udid, { booted: false, name, runtimeId, set });
    await this.#filesystem.mkdirp(join(set, udid, "data"));
    return done(`${udid}\n`);
  }

  /** why: a seed's make waits for the key the first boot's language step saves. */
  async #firstBoot(folder: string): Promise<void> {
    const preferences = join(folder, "data", "Library", "Preferences");
    await this.#filesystem.mkdirp(preferences);
    await this.#filesystem.writeFileAtomic(
      join(preferences, ".GlobalPreferences.plist"),
      "bplist00\u0000AppleLanguagesSchemaVersion\u0000",
    );
  }

  #devices(set: string): string {
    const devices = [...this.#simulators]
      .filter(([, simulator]) => simulator.set === set)
      .map(([udid, { booted, name }]) => ({
        dataPath: join(set, udid, "data"),
        name,
        state: booted ? "Booted" : "Shutdown",
        udid,
      }));
    return JSON.stringify({ devices: { [RUNTIME_ID]: devices } });
  }
}

const RUNTIME_IMAGES = JSON.stringify(
  Object.fromEntries(
    [
      ["18.4", "22E238"],
      ["26.5", "23F77"],
    ].map(([version, build]) => [
      `IMG-${version}`,
      {
        build,
        identifier: `IMG-${version}`,
        platformIdentifier: "com.apple.platform.iphonesimulator",
        runtimeIdentifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version!.replace(".", "-")}`,
        sizeBytes: 1_000,
        state: "Ready",
        version,
      },
    ]),
  ),
);

/** why: the verbs a boot's readiness steps run, which this Mac answers at once. */
const READY_VERBS: ReadonlySet<string> = new Set(["bootstatus", "listapps", "rename"]);

function shutDown(simulator: Simulator): ProcessResult {
  if (!simulator.booted) return failed("Unable to shutdown device in current state: Shutdown");
  simulator.booted = false;
  return done("");
}

function done(stdout: string): ProcessResult {
  return { code: 0, stderr: "", stdout };
}

function failed(stderr: string): ProcessResult {
  return { code: 1, stderr, stdout: "" };
}

/** why: the options of an iOS platform over such a Mac, each id its own, since a seed and a baseline of one test are two sources. */
export async function simctlHostOptions(): Promise<IosDriverOptions> {
  const filesystem = new MemoryFilesystem();
  let ids = 0;
  return {
    clock: new FakeClock(),
    database: await memorySourceDatabase(),
    driverConfig: { deviceRoot },
    filesystem,
    idGenerator: { generate: () => `id-${String((ids += 1))}` },
    instanceId,
    processRunner: new SimctlHost(filesystem),
    simlockHome: "/home/.simlock",
  };
}
