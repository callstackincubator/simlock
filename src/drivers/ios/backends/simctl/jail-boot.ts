import { dirname, join, sep } from "node:path";

import { DriverCrashError } from "../../../../driver-api/index.js";
import type { Clock } from "../../../../ports/clock/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { IdGenerator } from "../../../../ports/ids/index.js";
import type { ProcessRunner } from "../../../../ports/process/index.js";
import {
  descendants,
  type ProcessSupervisor,
  type ProcessTable,
  type ProcessTableListOptions,
} from "../../../../ports/supervision/index.js";
import { runCommand, type ProcessOutcome } from "../../command-run.js";
import type { IosDriverOptions } from "../../services.js";
import { programsOf, rootCandidates } from "./jail-root.js";
import { profileText } from "./jail-profile.js";
import type { Simctl } from "./simctl.js";
import type { SimctlCatalog } from "./simctl-parse.js";

const JAIL_COMMAND_TIMEOUT_MS = 10_000;
const TOKEN_LENGTH = 6;

type Jail = NonNullable<IosDriverOptions["jail"]>;

interface JailBootOptions {
  readonly clock: Clock;
  readonly deviceRoot: string;
  readonly filesystem: Filesystem;
  readonly idGenerator: IdGenerator;
  readonly jail: Jail;
  readonly processRunner: ProcessRunner;
  readonly processSupervisor: ProcessSupervisor | undefined;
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

/** why: ADR 0103 §7: the folder of a simulator's jail folder that the installer helper's staging path is redirected to (`Jail.swift` names it too). */
const STAGING_FOLDER = "staging";

/** why: ADR 0103 §2: the part of the iOS driver that makes a simulator's boot sandboxed (a profile of its own, compiled, and the jail's two keys) and checks, after it, that the sandbox took. */
export class JailBoot {
  readonly #options: JailBootOptions;
  readonly #roots = new Map<string, number>();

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
    await this.#plainStaging(join(folder, STAGING_FOLDER));
    const jailFolderReal = await filesystem.realpath(folder);
    const values = [
      `UDID=${udid}`,
      `TOKEN=${token}`,
      `DEVICE=${await filesystem.realpath(join(this.#options.deviceRoot, udid))}`,
      `RUNTIME=${runtimeRoot}`,
      `LIBRARY=${await filesystem.realpath(join(jail.directory, "libsimlock-jail.dylib"))}`,
      `HOME=${await filesystem.realpath(jail.home)}`,
      `XCODE=${await this.#xcodeContents()}`,
      `JAIL=${jailFolderReal}`,
      `LEASE_FILES=${await filesystem.realpath(jail.leaseFilesRoot)}`,
      `STAGING=${join(jailFolderReal, STAGING_FOLDER)}`,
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

  /** why: the profile grants read-write on `staging` inside the jail folder, and a tenant can replace that folder with a link; a boot removes a link or a file there and makes a folder, and `STAGING` is built from the resolved jail folder, never from resolving `staging`, so a link planted later grants only the jail folder's own `staging` name. */
  async #plainStaging(path: string): Promise<void> {
    const { filesystem } = this.#options;
    const found = await filesystem.lstat(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (found !== undefined && found.kind !== "directory") await filesystem.rm(path);
    await filesystem.mkdirp(path, { mode: 0o700 });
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
    const checked = await this.#check(udid, boot.program, { quick: false });
    if (checked === undefined) {
      throw new DriverCrashError(`the sandbox did not take on ${udid}: no launchd_sim found`);
    }
    const { outcome, root } = checked;
    if (outcome.kind === "finished" && outcome.result.code === 0) {
      this.#roots.set(udid, root);
      return;
    }
    const detail =
      outcome.kind === "finished"
        ? firstLine(outcome.result.stderr)
        : "simlock-jail did not answer in 10 s";
    throw new DriverCrashError(`the sandbox did not take on ${udid}: ${detail}`);
  }

  /** why: ADR 0103 §2 (X4): the pid of the root `launchd_sim` the last passing check of `udid` found, which is the identity of that boot; `undefined` before one and after the simulator is destroyed. */
  rootPid(udid: string): number | undefined {
    return this.#roots.get(udid);
  }

  /** why: a destroyed simulator's boot identity and jail folder go with it (S1). */
  async forget(udid: string): Promise<void> {
    this.#roots.delete(udid);
    await this.#options.filesystem.rm(join(this.#jailRoot, udid));
  }

  /** why: runs `simlock-jail check` on the simulator's root `launchd_sim` and every process under it; `undefined` when no process is proven its root. */
  async #check(
    udid: string,
    program: string,
    read: ProcessTableListOptions,
  ): Promise<{ readonly outcome: ProcessOutcome; readonly root: number } | undefined> {
    const entries = (await this.#options.processTable?.list(read)) ?? [];
    const candidates = rootCandidates(entries, join(this.#options.deviceRoot, udid));
    const root = await this.#root(candidates, program);
    if (root === undefined) return undefined;
    const rootEntry = entries.find((entry) => entry.pid === root);
    const pids =
      rootEntry === undefined ? [root] : descendants(rootEntry, entries).map((entry) => entry.pid);
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      join(this.#options.jail.directory, "simlock-jail"),
      ["check", ...pids.map(String)],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    return { outcome, root };
  }

  /**
   * why: ADR 0103 §3: what `listManaged` knows of each running simulator: `true` when its check passes, `false`
   * when it says the simulator is not sandboxed, and no entry when the check could not say (no evidence).
   */
  async inspect(
    running: readonly { readonly udid: string; readonly runtimeId: string }[],
  ): Promise<{ readonly verdicts: ReadonlyMap<string, boolean>; readonly rebooted: string[] }> {
    const verdicts = new Map<string, boolean>();
    const rebooted: string[] = [];
    if (running.length === 0) return { rebooted, verdicts };
    const catalog = await this.#options.simctl.loadCatalog();
    for (const { runtimeId, udid } of running) {
      const verdict = await this.#verdict(udid, catalog, runtimeId, rebooted).catch(
        () => undefined,
      );
      if (verdict !== undefined) verdicts.set(udid, verdict);
    }
    return { rebooted, verdicts };
  }

  async #verdict(
    udid: string,
    catalog: SimctlCatalog,
    runtimeId: string,
    rebooted: string[],
  ): Promise<boolean | undefined> {
    const root = catalog.runtimes.find((runtime) => runtime.identifier === runtimeId)?.runtimeRoot;
    if (root === undefined) return undefined;
    const program = await this.#options.filesystem.realpath(join(root, "sbin", "launchd_sim"));
    // why: one listing reads the table once per running simulator, and startup gives the whole listing 60 s; an unread table is no evidence here, so a starved read gets the quick try only. That limit does not bound a read the kernel holds, which ends with the hold.
    const checked = await this.#check(udid, program, { quick: true });
    if (checked?.outcome.kind !== "finished") return undefined;
    const outcome = checked.outcome;
    if (outcome.result.code === 0) {
      // why: ADR 0103 §3 (X4): a root with another pid than the last boot recorded is a boot simlock did not make; the new pid is the simulator's identity from here on, and a first sight after a restart is no reboot, since no tunnel survives a restart.
      const known = this.#roots.get(udid);
      this.#roots.set(udid, checked.root);
      if (known !== undefined && known !== checked.root) rebooted.push(udid);
      return true;
    }
    return outcome.result.code === 1 ? false : undefined;
  }

  /**
   * why: ADR 0103 §2: a copy of `launchd_sim` run from a simulator's folder keeps Apple's signature and cannot be killed from inside, and the delete takes the file away, so the processes whose program lies there are listed before it. Every process is asked, never only those whose command names the folder: a tenant sets its own command line.
   */
  async programsInFolder(udid: string): Promise<readonly number[]> {
    const folder = join(this.#options.deviceRoot, udid);
    const entries = (await this.#options.processTable?.list()) ?? [];
    const candidates = entries.map((entry) => entry.pid);
    if (candidates.length === 0) return [];
    const programs = await this.#programs(candidates);
    return candidates.filter((pid) => programs.get(pid)?.startsWith(`${folder}${sep}`) === true);
  }

  /** why: the part of the listing that outlived the delete is ended; a pid that already exited gets no signal. */
  killRunning(pids: readonly number[]): void {
    const supervisor = this.#options.processSupervisor;
    for (const pid of pids) {
      if (supervisor?.isAlive(pid) === true) supervisor.signal(pid, "SIGKILL");
    }
  }

  async #programs(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
    const outcome = await runCommand(
      this.#options.processRunner,
      this.#options.clock,
      "lsof",
      ["-a", "-d", "txt", "-Fpn", "-p", pids.join(",")],
      JAIL_COMMAND_TIMEOUT_MS,
    );
    return outcome.kind === "finished" ? programsOf(outcome.result.stdout) : new Map();
  }

  async #root(candidates: readonly number[], program: string): Promise<number | undefined> {
    if (candidates.length === 0) return undefined;
    const programs = await this.#programs(candidates);
    return candidates.find((pid) => programs.get(pid) === program);
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}
