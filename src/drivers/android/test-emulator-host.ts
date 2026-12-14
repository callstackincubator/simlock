import type {
  BoundedRunOptions,
  ProcessHandle,
  ProcessResult,
  ProcessRunner,
  ProcessRunOptions,
} from "../../ports/process/index.js";
import type { ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { basename, dirname, join } from "node:path";
import {
  ANDROID_SDK_ROOT,
  processResult,
  pixelDevices,
  avdDirectory,
  binaries,
  ok,
} from "./test-sdk-fixtures.js";
import { emulatorHelpListing, writeSeedFiles } from "./test-seed-harness.js";

/**
 * why: The emulators on one machine, which outlive any one daemon: as much of `avdmanager`,
 * `emulator` and `adb` as provisioning, booting, saving a snapshot and stopping use. Each
 * `runner()` is one daemon process's view of it -- the driver keeps its port reservations per
 * runner, as a real daemon keeps them per process.
 *
 * Two behaviours are the real tools', not Simlock's. An emulator told to take a console port
 * another one holds exits at once: `emulator -help` (36.1.9) says that "if any of these ports
 * is already used, the emulator will fail to start". And a serial is answered by whichever
 * emulator is listening on its port.
 */
/** why: what one `emulator -avd` launch does: the text its log file holds, and whether it boots (the default), exits at once or never gets ready. */
export interface LaunchBehaviour {
  readonly ends?: "boots" | "dies" | "exits" | "hangs";
  readonly log?: string;
}

export class EmulatorHost {
  /** why: the AVD folder each console port's emulator runs, as its `emu avd path` answers it. */
  readonly #listening = new Map<number, string>();
  readonly #exits = new Map<number, () => void>();
  readonly #pids = new Map<number, number>();
  /** why: the console ports whose emulator exits when its boot animation is first asked, after its boot properties passed. */
  readonly #dying = new Set<number>();
  /** why: the `logcat` listeners a driver has open; a default network that comes up is announced to each. */
  readonly #logcats = new Set<(line: string) => void>();
  #nextPid = 1;
  /** why: the network id `dumpsys connectivity` names as the default one; `undefined` before the guest has one. A real emulator has one almost at once, so a test that is about the wait sets it to `undefined`. */
  defaultNetwork: number | undefined = 100;
  /** why: what the device's `dumpsys jobscheduler` cut to its `Active jobs:` section prints; `undefined` fails the read. No job runs unless a test says so. */
  jobs: string | undefined = "Active jobs:\n  N/A\n";
  /** why: what `emu avd snapshot list` prints; a test of a save that did not take empties it. */
  snapshotListing = "simlock_boot\n";
  /** why: what each launch does, told by its arguments; every launch boots with an empty log unless a test says otherwise. */
  launchBehaviour: (args: readonly string[]) => LaunchBehaviour = () => ({});
  /** why: the first line `emulator -version` prints. */
  version = "Android emulator version 36.1.9";
  /** why: `emulator -version` exits 1 with this error; `undefined` leaves it answering. */
  versionError: string | undefined;
  /** why: the folder `emu avd path` answers in place of the running emulator's own; `undefined` leaves the emulator's own. */
  avdPathAnswer: string | undefined;
  /** why: the error `avdmanager create` prints and exits 1 with; `undefined` leaves it working. */
  avdmanagerCreateError: string | undefined;
  /** why: the log files launches write, awaited before an adb answer or an exit is seen, so a log is there when the driver reads it. */
  readonly #logWrites: Promise<unknown>[] = [];

  constructor(private readonly filesystem: MemoryFilesystem) {}

  pathAnswering(serial: string | undefined): string | undefined {
    return this.#listening.get(consolePortOf(serial));
  }

  /** why: how many `logcat` listeners are still open; a settle that ends leaves none. */
  get openLogcats(): number {
    return this.#logcats.size;
  }

  /** why: the guest's ConnectivityService picking a default network: the line `logcat` prints for it, to every open listener. */
  announceDefaultNetwork(): void {
    for (const announce of this.#logcats) {
      announce(
        "ConnectivityService: Sending CONNECTED broadcast for type 1 [100 WIFI] isDefaultNetwork=true",
      );
    }
  }

  /** why: an emulator that dies on its own, as one does when the guest crashes or the host runs out of memory. */
  crash(serial: string): void {
    this.#exit(consolePortOf(serial));
  }

  /** why: the pid the runner gave the emulator listening on a serial, which is what a process table names as the root of its tree. */
  pidAnswering(serial: string | undefined): number | undefined {
    return this.#pids.get(consolePortOf(serial));
  }

  /** why: the id of the device whose AVD answers: a copy's folder name, or an old-layout AVD's name. */
  avdAnswering(serial: string | undefined): string | undefined {
    const folder = this.#listening.get(consolePortOf(serial));
    if (folder === undefined) return undefined;
    const home = dirname(folder);
    return home === avdDirectory ? basename(folder, ".avd") : basename(home);
  }

  runner(): ProcessRunner {
    return {
      run: (command, args, options) => this.#run(command, args, options?.env),
      spawn: (command, args, options) =>
        command === binaries.sdkmanager && args[0] === "--uninstall"
          ? this.#uninstall(args[1] ?? "")
          : this.#spawn(command, args, options),
      spawnStreaming: (command, args) => {
        throw new Error(`Unexpected streaming invocation: ${command} ${args.join(" ")}`);
      },
    };
  }

  async #run(
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv | undefined,
  ): Promise<ProcessResult> {
    await Promise.all(this.#logWrites);
    const result =
      command === binaries.avdmanager
        ? await this.#avdmanager(args, env?.["ANDROID_AVD_HOME"] ?? avdDirectory)
        : command === binaries.adb
          ? this.#adb(args)
          : command === binaries.emulator
            ? this.#emulatorQuery(args)
            : undefined;
    if (result === undefined) {
      throw new Error(`Unexpected process invocation: ${command} ${args.join(" ")}`);
    }
    return result;
  }

  /** why: `sdkmanager --uninstall <package>` deletes the image's folder, as the real tool does; the driver runs it as a bounded spawn. */
  #uninstall(packageName: string): ProcessHandle {
    const exited = this.filesystem
      .rm(join(ANDROID_SDK_ROOT, packageName.split(";").join("/")))
      .then(() => ({ code: 0, stderr: "", stdout: "" }));
    return {
      kill: () => undefined,
      pid: this.#nextPid++,
      stderr: emptyLines(),
      stdout: emptyLines(),
      unref: () => undefined,
      wait: () => exited,
    };
  }

  async #avdmanager(args: readonly string[], home: string): Promise<ProcessResult | undefined> {
    if (args[0] === "list") return ok(pixelDevices);
    const avdName = args[args.indexOf("-n") + 1] ?? "";
    if (args[0] === "delete") {
      await this.filesystem.rm(`${home}/${avdName}.avd`);
      return ok();
    }
    if (args[0] !== "create") return undefined;
    if (this.avdmanagerCreateError !== undefined) {
      return { code: 1, stderr: this.avdmanagerCreateError, stdout: "" };
    }
    await writeSeedFiles(this.filesystem, home, "hw.ramSize=2048\n", avdName);
    return ok();
  }

  // fallow-ignore-next-line complexity -- one fake adb: each branch answers one command of the table.
  #adb(args: readonly string[]): ProcessResult | undefined {
    if (args[0] === "devices") {
      const lines = [...this.#listening.keys()].map((port) => `emulator-${port}\tdevice\n`);
      return ok(`List of devices attached\n${lines.join("")}`);
    }
    if (args[0] !== "-s") return undefined;
    const port = consolePortOf(args[1]);
    if (!this.#listening.has(port)) {
      return { code: 1, stderr: `adb: device '${args[1]}' not found`, stdout: "" };
    }
    const rest = args.slice(2).join(" ");
    if (rest === "shell getprop init.svc.bootanim" && this.#dying.delete(port)) {
      this.#exit(port);
      return { code: 1, stderr: `error: device '${args[1]}' offline`, stdout: "" };
    }
    if (rest === "emu kill" || rest === "shell reboot -p") {
      this.#exit(port);
      return ok("OK: killing emulator, bye bye\n");
    }
    if (rest === "emu avd snapshot list") return ok(this.snapshotListing);
    if (rest === "shell dumpsys connectivity") {
      return ok(`Active default network: ${this.defaultNetwork ?? "none"}\n`);
    }
    if (rest === "shell dumpsys jobscheduler | grep -A 1 Active.jobs:") {
      return this.jobs === undefined ? { code: 1, stderr: "", stdout: "" } : ok(this.jobs);
    }
    if (rest.startsWith("shell echo ")) return ok();
    if (rest.startsWith("shell getprop ro.boot.qemu.avd_name; head -c ")) {
      return ok(`${basename(this.#listening.get(port) ?? "", ".avd")}\n`);
    }
    if (rest === "emu avd path") {
      return ok(`${this.avdPathAnswer ?? this.#listening.get(port) ?? ""}\r\nOK\r\n`);
    }
    const answer = ADB_ANSWERS.get(rest);
    return answer === undefined ? undefined : ok(answer);
  }

  #spawn(
    command: string,
    args: readonly string[],
    options: ProcessRunOptions | undefined,
  ): ProcessHandle {
    if (command === binaries.adb && args.includes("logcat")) return this.#logcat();
    if (command !== binaries.emulator || args[0] !== "-avd") {
      throw new Error(`Unexpected spawn: ${command} ${args.join(" ")}`);
    }
    return this.#launchEmulator(args, options);
  }

  #launchEmulator(args: readonly string[], options: ProcessRunOptions | undefined): ProcessHandle {
    const avdName = join(
      options?.env?.["ANDROID_AVD_HOME"] ?? avdDirectory,
      `${args[1] ?? ""}.avd`,
    );
    const port = Number(args[args.indexOf("-port") + 1]);
    let exit!: (result: ProcessResult) => void;
    const exited = new Promise<ProcessResult>((resolve) => {
      exit = resolve;
    });
    const launched = this.#launched(args, options);
    const { ends } = launched;
    let { written } = launched;
    const boots = ends === "boots" || ends === "dies";
    const bound = boots && !this.#listening.has(port);
    const pid = this.#nextPid++;
    if (ends === "exits") exit({ code: 1, stderr: "", stdout: "" });
    if (bound) {
      this.#bind(port, avdName, pid, ends === "dies", () =>
        exit({ code: 0, stderr: "", stdout: "" }),
      );
    } else if (boots) {
      written = this.#refusalLogged(written, options);
      exit({ code: 1, stderr: HELD_PORT_REFUSAL, stdout: "" });
    }
    return {
      // why: Killing an emulator that never bound must not stop the one that did.
      kill: () => {
        if (bound && this.#listening.get(port) === avdName) this.#exit(port);
        if (ends === "hangs") exit({ code: null, signal: "SIGKILL", stderr: "", stdout: "" });
      },
      pid,
      stderr: emptyLines(),
      stdout: emptyLines(),
      unref: () => undefined,
      wait: async () => {
        await written;
        return await exited;
      },
    };
  }

  /** why: an emulator that took its console port: the folder it runs, its pid, how it ends, and whether it dies at its first boot animation probe. */
  #bind(port: number, avdName: string, pid: number, dies: boolean, end: () => void): void {
    this.#listening.set(port, avdName);
    this.#pids.set(port, pid);
    this.#exits.set(port, end);
    if (dies) this.#dying.add(port);
  }

  /** why: the real emulator prints the refusal of a held console port to its own log, which a failed boot quotes. */
  #refusalLogged(written: Promise<void>, options: ProcessRunOptions | undefined): Promise<void> {
    if (typeof options?.stdio !== "object") return written;
    const { file } = options.stdio;
    const logged = written.then(
      async () =>
        await this.filesystem.writeFileInPlace(file, `${HELD_PORT_REFUSAL}\n`, { mode: 0o600 }),
    );
    this.#logWrites.push(logged);
    return logged;
  }

  /** why: what this launch does and the write of the log it leaves, which a wait on the handle outlasts. */
  #launched(
    args: readonly string[],
    options: ProcessRunOptions | undefined,
  ): { readonly ends: NonNullable<LaunchBehaviour["ends"]>; readonly written: Promise<void> } {
    const behaviour = this.launchBehaviour(args);
    const written =
      behaviour.log !== undefined && typeof options?.stdio === "object"
        ? this.filesystem.writeFileInPlace(options.stdio.file, behaviour.log, { mode: 0o600 })
        : Promise.resolve();
    this.#logWrites.push(written);
    return { ends: behaviour.ends ?? "boots", written };
  }

  /** why: the two read-only `emulator` calls the fake answers; any other is unexpected. */
  #emulatorQuery(args: readonly string[]): ProcessResult | undefined {
    if (args[0] === "-version") {
      return this.versionError === undefined
        ? ok(this.version)
        : { code: 1, stderr: this.versionError, stdout: "" };
    }
    if (args[0] === "-help") return ok(emulatorHelpListing);
    return undefined;
  }

  /** why: a one-shot `logcat -m 1`: it ends with the first line it prints, or when it is killed. */
  #logcat(): ProcessHandle {
    let end!: (result: ProcessResult) => void;
    const ended = new Promise<ProcessResult>((resolve) => {
      end = resolve;
    });
    const announce = (line: string) => {
      this.#logcats.delete(announce);
      end({ code: 0, stderr: "", stdout: `${line}\n` });
    };
    this.#logcats.add(announce);
    return {
      kill: () => {
        this.#logcats.delete(announce);
        end({ code: null, stderr: "", stdout: "" });
      },
      pid: this.#nextPid++,
      stderr: emptyLines(),
      stdout: emptyLines(),
      unref: () => undefined,
      wait: () => ended,
    };
  }

  #exit(port: number): void {
    this.#listening.delete(port);
    this.#exits.get(port)?.();
    this.#exits.delete(port);
  }
}

export class RecordingRunner implements ProcessRunner {
  readonly calls: { args: readonly string[]; command: string; options: ProcessRunOptions }[] = [];

  constructor(private readonly inner: ProcessRunner) {}

  run(command: string, args: readonly string[], options: BoundedRunOptions) {
    this.calls.push({ args, command, options });
    return this.inner.run(command, args, options);
  }

  spawn(command: string, args: readonly string[], options: ProcessRunOptions = {}) {
    this.calls.push({ args, command, options });
    return this.inner.spawn(command, args, options);
  }

  spawnStreaming(...args: Parameters<ProcessRunner["spawnStreaming"]>) {
    return this.inner.spawnStreaming(...args);
  }
}

/** why: the one line the emulator (37.2.13) prints when its `-port` setup fails, as `host-gpu.ts` reads it. */
const HELD_PORT_REFUSAL =
  "It seems too many emulator instances are running on this machine. Aborting.";

const ADB_ANSWERS = new Map([
  ["shell getprop sys.boot_completed", "1\n"],
  ["shell getprop init.svc.bootanim", "stopped\n"],
  ["shell pm path android", "package:/system/framework/framework-res.apk\n"],
  ["shell sync", ""],
  ["emu avd snapshot save simlock_boot", "OK\n"],
  ["emu avd snapshot list", "simlock_boot\n"],
]);

export function consolePortOf(serial: string | undefined): number {
  return Number(/^emulator-(\d+)$/.exec(serial ?? "")?.[1]);
}

export async function* emptyLines(): AsyncIterable<string> {}

/** why: what a running copy answers to `emu avd path`: the AVD inside its own folder. */
export function copyPathExpectation(
  serial: string,
  folder = "simlock_one",
): ScriptedProcessExpectation {
  return processResult(
    binaries.adb,
    ["-s", serial, "emu", "avd", "path"],
    `${join(avdDirectory, folder, "simlock.avd")}\r\nOK\r\n`,
  );
}
