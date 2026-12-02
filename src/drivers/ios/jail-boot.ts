import { dirname, join } from "node:path";

import { DriverCrashError } from "../../core/index.js";
import type {
  Clock,
  Filesystem,
  IdGenerator,
  ProcessRunner,
  ProcessTable,
} from "../../ports/index.js";
import { runCommand } from "./command-run.js";
import type { IosSimctlDriverOptions } from "./driver-options.js";
import { descendantsOf, programsOf, rootCandidates } from "./jail-root.js";
import { profileText } from "./jail-profile.js";
import type { Simctl } from "./simctl.js";

const JAIL_COMMAND_TIMEOUT_MS = 10_000;
const TOKEN_LENGTH = 6;

type Jail = NonNullable<IosSimctlDriverOptions["jail"]>;

interface JailBootOptions {
  readonly clock: Clock;
  readonly deviceRoot: string;
  readonly filesystem: Filesystem;
  readonly idGenerator: IdGenerator;
  readonly jail: Jail;
  readonly processRunner: ProcessRunner;
  readonly processTable: ProcessTable | undefined;
  readonly reversePorts: readonly number[];
  readonly simctl: Simctl;
  readonly simlockHome: string;
}

/** why: what a sandboxed boot hands on: the environment `simctl boot` runs with, and the program the simulator's root `launchd_sim` must be. */
export interface JailedBoot {
  readonly environment: NodeJS.ProcessEnv;
  readonly program: string;
}

/** why: ADR 0103 §2: the part of the iOS driver that makes a simulator's boot sandboxed (a profile of its own, compiled, and the jail's two keys) and checks, after it, that the sandbox took. */
export class JailBoot {
  readonly #options: JailBootOptions;

  constructor(options: JailBootOptions) {
    this.#options = options;
  }

  get #jailRoot(): string {
    return join(this.#options.simlockHome, "jail");
  }

  async prepare(udid: string, runtimeId: string): Promise<JailedBoot> {
    const { filesystem, jail } = this.#options;
    const folder = join(this.#jailRoot, udid);
    await filesystem.mkdirp(folder, { mode: 0o700 });
    const token = this.#token();
    const runtimeRoot = await this.#runtimeRoot(runtimeId);
    await filesystem.mkdirp(jail.leaseFilesRoot, { mode: 0o700 });
    const values = [
      `UDID=${udid}`,
      `TOKEN=${token}`,
      `DEVICE=${await filesystem.realpath(join(this.#options.deviceRoot, udid))}`,
      `RUNTIME=${runtimeRoot}`,
      `LIBRARY=${await filesystem.realpath(join(jail.directory, "libsimlock-jail.dylib"))}`,
      `HOME=${await filesystem.realpath(jail.home)}`,
      `XCODE=${await this.#xcodeContents()}`,
      `JAIL=${await filesystem.realpath(folder)}`,
      `LEASE_FILES=${await filesystem.realpath(jail.leaseFilesRoot)}`,
    ];
    await this.#compile(udid, folder, values);
    await filesystem.writeFileAtomic(join(folder, "grants"), "");
    if (await filesystem.exists(join(folder, "ack"))) await filesystem.rm(join(folder, "ack"));
    await filesystem.writeFileAtomic(join(folder, "token"), token);
    return {
      environment: {
        ...jail.baseEnvironment,
        SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: join(jail.directory, "libsimlock-jail.dylib"),
        SIMCTL_CHILD_SIMLOCK_JAIL_DIR: this.#jailRoot,
      },
      program: await filesystem.realpath(join(runtimeRoot, "sbin", "launchd_sim")),
    };
  }

  /** why: the token is only what tells one simulator's socket folders from another's, so six characters of a generated id are enough. */
  #token(): string {
    return this.#options.idGenerator
      .generate()
      .replaceAll(/[^A-Za-z0-9]/g, "")
      .slice(0, TOKEN_LENGTH);
  }

  async #runtimeRoot(runtimeId: string): Promise<string> {
    const catalog = await this.#options.simctl.loadCatalog();
    const root = catalog.runtimes.find((runtime) => runtime.identifier === runtimeId)?.runtimeRoot;
    if (root === undefined) throw new DriverCrashError(`no runtime root known for ${runtimeId}`);
    return await this.#options.filesystem.realpath(root);
  }

  async #xcodeContents(): Promise<string> {
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      "xcode-select",
      ["-p"],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    if (outcome.kind !== "finished" || outcome.result.code !== 0) {
      throw new DriverCrashError("xcode-select -p did not name the selected Xcode");
    }
    return await this.#options.filesystem.realpath(dirname(outcome.result.stdout.trim()));
  }

  async #compile(udid: string, folder: string, values: readonly string[]): Promise<void> {
    const { filesystem, jail, reversePorts } = this.#options;
    const base = await filesystem.readFile(join(jail.directory, "profile.sb"));
    await filesystem.writeFileAtomic(
      join(folder, "profile.sb"),
      profileText(base, udid, reversePorts),
    );
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      join(jail.directory, "simlock-jail"),
      ["compile", join(folder, "profile.sb"), join(folder, "profile"), ...values],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    if (outcome.kind === "finished" && outcome.result.code === 0) return;
    const detail = outcome.kind === "finished" ? firstLine(outcome.result.stderr) : "timed out";
    throw new DriverCrashError(`could not compile the sandbox for ${udid}: ${detail}`);
  }

  /** why: ADR 0103 §2: a simulator is granted only after `simlock-jail check` says its root `launchd_sim` and every process under it run sandboxed. */
  async verify(udid: string, boot: JailedBoot): Promise<void> {
    const entries = (await this.#options.processTable?.list()) ?? [];
    const candidates = rootCandidates(entries, join(this.#options.deviceRoot, udid));
    const root = await this.#root(candidates, boot.program);
    if (root === undefined) {
      throw new DriverCrashError(`the sandbox did not take on ${udid}: no launchd_sim found`);
    }
    const pids = [root, ...descendantsOf(entries, root)];
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      join(this.#options.jail.directory, "simlock-jail"),
      ["check", ...pids.map(String)],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    if (outcome.kind === "finished" && outcome.result.code === 0) return;
    const detail =
      outcome.kind === "finished"
        ? firstLine(outcome.result.stderr)
        : "simlock-jail did not answer in 10 s";
    throw new DriverCrashError(`the sandbox did not take on ${udid}: ${detail}`);
  }

  async #root(candidates: readonly number[], program: string): Promise<number | undefined> {
    if (candidates.length === 0) return undefined;
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      "lsof",
      ["-a", "-d", "txt", "-Fpn", "-p", candidates.join(",")],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    if (outcome.kind !== "finished") return undefined;
    const programs = programsOf(outcome.result.stdout);
    return candidates.find((pid) => programs.get(pid) === program);
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}
