import { basename, dirname } from "node:path";

import type { Clock, TimerHandle } from "../clock/index.js";
import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "../process/index.js";

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

// why: the test must read the plist the way launchd does, as typed XML, so it does not depend on
// the order or the spacing the adapter happens to write.
export function parsePlist(xml: string): PlistValue {
  const tokens = [...xml.matchAll(/<(\/?)([a-z]+)[^>]*?(\/?)>|([^<]+)/g)].filter(
    (token) => token[4] === undefined || token[4].trim() !== "",
  );
  let index = tokens.findIndex((token) => token[2] === "plist") + 1;
  const text = (): string => {
    const value = tokens[index]?.[4] ?? "";
    index += 1;
    return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  };
  const list = (): PlistValue[] => {
    const items: PlistValue[] = [];
    while (tokens[index]?.[1] !== "/") items.push(value());
    index += 1;
    return items;
  };
  const dict = (): { [key: string]: PlistValue } => {
    const entries: { [key: string]: PlistValue } = {};
    while (tokens[index]?.[1] !== "/") {
      index += 1;
      const key = text();
      index += 1;
      entries[key] = value();
    }
    index += 1;
    return entries;
  };
  const scalar = (tag: string | undefined): PlistValue => {
    const content = tokens[index]?.[1] === "/" ? "" : text();
    index += 1;
    return tag === "integer" ? Number(content) : content;
  };
  const value = (): PlistValue => {
    const tag = tokens[index]?.[2];
    index += 1;
    const keywords: Record<string, () => PlistValue> = {
      true: () => true,
      false: () => false,
      array: list,
      dict,
    };
    return (keywords[tag ?? ""] ?? (() => scalar(tag)))();
  };
  return value();
}

/** why: a wait in a test ends as soon as it is asked for, and the time it would have taken still passes. */
export class SkippingClock implements Clock {
  #now = 0;
  now(): number {
    return this.#now;
  }
  setTimer(delayMs: number, callback: () => void): TimerHandle {
    this.#now += delayMs;
    queueMicrotask(callback);
    return {};
  }
  cancel(): void {}
}

type Environment = Readonly<Record<string, string>>;

interface Job {
  readonly plist: string;
  launched: boolean;
  socket: string | undefined;
  pid: number | undefined;
  /** why: how many more looks a job that was told to stop still runs for. */
  ending: number | undefined;
  bootedOut: boolean;
  /** why: the launcher had to kill its Node, so the job ends with 137 and launchd starts it again (`KeepAlive`, `SuccessfulExit` false). */
  killed: boolean;
  /** why: what the process that runs was given, which a file that was rewritten since does not show. */
  environment: Environment;
}

/** why: 300 s, at the 100 ms between two looks. */
const LOOKS_TO_KILL = 3_000;

const answer = (code: number, stdout = "", stderr = ""): ProcessResult => ({
  code,
  stdout,
  stderr,
});

/**
 * why: stands for macOS as the service manager meets it: launchd's jobs, `sudo`, `plutil` and Launch
 * Services over the test's files, so a journey of several commands is one state and not a script of
 * calls. The rules are the ones ADR 0134 measured: only root loads and unloads a job of the system
 * domain, and a kickstart of a job that runs does nothing.
 */
export class FakeLaunchd implements ProcessRunner {
  readonly commands: string[] = [];
  /** why: for each process launchd started, the Node it runs: from `service.json` under the launcher, else from the plist. */
  readonly startedNodes: string[] = [];
  readonly nodeVersions = new Map<string, string>();
  /** why: how many looks a stopped job still runs for before it is gone. */
  stopTakes = 0;
  refusesLoads = false;
  /** why: runs before a load is answered, so a test can refuse one load and not the next. */
  onLoad: () => void = () => undefined;
  /** why: false is a daemon that ends or hangs before it has a socket. */
  answers: (environment: Environment) => Promise<boolean> = async () => true;
  /** why: what `sudo` does with a password: takes it, refuses it, is stopped at its limit with none typed, or takes it and remembers nothing. */
  sudo: "accepts" | "refuses" | "times-out" | "forgets" = "accepts";
  /** why: whether an approval holds now, which is all `sudo -n` goes by. */
  approved = true;
  /** why: the groups of the user, which say who may use `sudo`. */
  groups = "staff admin";
  /** why: whether the user is logged in at the screen, which is when launchd has a `gui` domain. */
  atScreen = true;
  onPasswordPrompt: () => void = () => undefined;
  /** why: runs when launchd starts a job, before its daemon answers, so a test sees what the files held then. */
  onStart: (environment: Environment) => Promise<void> = async () => undefined;
  /** why: a hung Node that does nothing at SIGTERM. */
  ignoresTerm: (environment: Environment) => boolean = () => false;
  /** why: Ctrl-C at the terminal while a call runs. It ends a child that is in the terminal's group and does not ignore it. */
  ctrlC: (line: string) => boolean = () => false;
  readonly #jobs = new Map<string, Job>();
  #nextPid = 100;

  constructor(private readonly filesystem: Filesystem) {}

  async run(
    command: string,
    args: readonly string[],
    options: ProcessRunOptions = {},
  ): Promise<ProcessResult> {
    const line = [command, ...args].join(" ");
    this.commands.push(line);
    if (this.ctrlC(line) && options.keepsTerminal === true && !options.ignoresTerminalSignals) {
      return { code: null, signal: "SIGINT", stdout: "", stderr: "" };
    }
    return command === "sudo"
      ? this.#sudo(args, options.input ?? "")
      : this.#program(command, args, options.input ?? "", false);
  }

  async #sudo(args: readonly string[], input: string): Promise<ProcessResult> {
    if (args[0] === "-v") return this.#askPassword();
    if (!this.approved) return answer(1, "", "sudo: a password is required");
    return this.#program(args[1] ?? "", args.slice(2), input, true);
  }

  #askPassword(): ProcessResult {
    if (this.approved) return answer(0);
    this.onPasswordPrompt();
    if (this.sudo === "times-out") return { code: null, stdout: "", stderr: "" };
    if (this.sudo === "refuses") return answer(1, "", "sudo: 3 incorrect password attempts");
    this.approved = this.sudo === "accepts";
    return answer(0);
  }

  spawn(): never {
    throw new Error("unused");
  }

  spawnStreaming(): never {
    throw new Error("unused");
  }

  isRunning(target: string): boolean {
    return this.#jobs.get(target)?.pid !== undefined;
  }

  isLoaded(target: string): boolean {
    return this.#jobs.has(target);
  }

  /** why: the variables of the process that runs, `undefined` when none does. */
  environmentOf(target: string): Environment | undefined {
    return this.isRunning(target) ? this.#jobs.get(target)?.environment : undefined;
  }

  /** why: launchd ends every job of a login session with it, and answers for none of them after. */
  async logOut(): Promise<void> {
    for (const target of this.#jobs.keys()) {
      if (!target.startsWith("gui/")) continue;
      await this.stopJob(target);
      this.#jobs.delete(target);
    }
    this.atScreen = false;
  }

  /** why: what `daemon stop` does to the job: the daemon gives up its socket, then its process ends. */
  async stopJob(target: string): Promise<void> {
    const job = this.#jobs.get(target);
    if (job?.pid === undefined) return;
    job.ending = this.stopTakes;
    if (job.socket !== undefined) await this.filesystem.rm(job.socket);
  }

  /** why: the launcher kills a Node that does not end within 300 s, and one with no launcher goes on. */
  async #terminate(target: string): Promise<void> {
    const job = this.#jobs.get(target);
    if (job === undefined || !this.ignoresTerm(job.environment)) return this.stopJob(target);
    if (!job.launched || job.ending !== undefined) return;
    job.killed = true;
    job.ending = LOOKS_TO_KILL;
  }

  async #program(
    command: string,
    args: readonly string[],
    input: string,
    root: boolean,
  ): Promise<ProcessResult> {
    const path = args.at(-1) ?? "";
    const version = this.nodeVersions.get(command);
    if (version !== undefined) return answer(0, `v${version}\n`);
    const anyone: Record<string, () => Promise<ProcessResult>> = {
      // why: the user may signal a process of their own in either domain. One that ends at that exits with 0, so launchd starts no other.
      kill: async () => {
        const [target] = [...this.#jobs].find(([, { pid }]) => String(pid) === args[1]) ?? [];
        if (target === undefined) return answer(1, "", "kill: no such process");
        await this.#terminate(target);
        return answer(0);
      },
      id: async () => answer(0, args[0] === "-Gn" ? `${this.groups}\n` : "staff\n"),
      launchctl: () => this.#launchctl(args, root),
      lsregister: async () => answer(0),
      plutil: async () =>
        answer(0, JSON.stringify(parsePlist(await this.filesystem.readFile(path)))),
      true: async () => answer(0),
    };
    // why: by its whole path, because a bare name under sudo comes from the user's PATH.
    const onlyRoot: Record<string, () => Promise<ProcessResult>> = {
      "/bin/rm": async () => {
        await this.filesystem.rm(path);
        return answer(0);
      },
      "/usr/bin/install": () => this.#write(path, ""),
      "/usr/bin/tee": () => this.#write(path, input),
    };
    const run = anyone[basename(command)] ?? (root ? onlyRoot[command] : undefined);
    if (run === undefined) throw new Error(`Unexpected program: ${command}, root: ${String(root)}`);
    return run();
  }

  async #write(path: string, contents: string): Promise<ProcessResult> {
    await this.filesystem.mkdirp("/Library/LaunchDaemons");
    await this.filesystem.writeFileAtomic(path, contents);
    return answer(0);
  }

  async #launchctl(args: readonly string[], root: boolean): Promise<ProcessResult> {
    const [verb = "", target = "", plist = ""] = args;
    const refused = target.startsWith("system") && !root;
    if (verb === "print") return this.#print(target);
    if (verb === "bootstrap") return this.#bootstrap(target, plist, refused);
    const job = this.#jobs.get(target);
    if (job === undefined) return answer(3, "", "No such process");
    if (verb === "kickstart") return job.pid === undefined ? this.#start(job) : answer(0);
    return refused ? answer(1, "", "Operation not permitted") : this.#bootout(target, job);
  }

  async #bootstrap(domain: string, plist: string, refused: boolean): Promise<ProcessResult> {
    const { Label } = parsePlist(await this.filesystem.readFile(plist)) as { Label: string };
    const name = `${domain}/${Label}`;
    this.onLoad();
    if (
      refused ||
      (!this.atScreen && domain.startsWith("gui")) ||
      this.refusesLoads ||
      this.#jobs.has(name)
    ) {
      return answer(5, "", "Bootstrap failed: 5: Input/output error");
    }
    const job: Job = {
      plist,
      launched: false,
      socket: undefined,
      pid: undefined,
      ending: undefined,
      bootedOut: false,
      killed: false,
      environment: {},
    };
    this.#jobs.set(name, job);
    return this.#start(job);
  }

  async #bootout(target: string, job: Job): Promise<ProcessResult> {
    job.bootedOut = true;
    if (job.pid === undefined) this.#jobs.delete(target);
    else if (job.ending === undefined) {
      await this.stopJob(target);
      if (this.ignoresTerm(job.environment)) job.ending = LOOKS_TO_KILL;
    }
    return answer(0);
  }

  async #ended(target: string, job: Job): Promise<void> {
    job.pid = undefined;
    job.ending = undefined;
    if (job.bootedOut) this.#jobs.delete(target);
    else if (job.killed) {
      job.killed = false;
      await this.#start(job);
    }
  }

  async #print(target: string): Promise<ProcessResult> {
    if (target.split("/").length === 2 && target.startsWith("gui/")) {
      return answer(this.atScreen ? 0 : 113);
    }
    const job = this.#jobs.get(target);
    if (job === undefined) return answer(113);
    if (job.ending === 0) await this.#ended(target, job);
    else if (job.ending !== undefined) job.ending -= 1;
    if (!this.#jobs.has(target)) return answer(113);
    const pid = job.pid === undefined ? "" : `\tpid = ${String(job.pid)}\n`;
    return answer(0, `${target} = {\n${pid}\tendpoints = {\n\t\tpid = 1\n\t}\n}\n`);
  }

  async #start(job: Job): Promise<ProcessResult> {
    const plist = parsePlist(await this.filesystem.readFile(job.plist)) as {
      ProgramArguments: string[];
      StandardOutPath: string;
      EnvironmentVariables?: Environment;
    };
    const [program = "", node = ""] = plist.ProgramArguments;
    const file = program.replace(/Simlock\.app\/.*$/, "service.json");
    const launched = file !== program;
    const saved = launched
      ? (JSON.parse(await this.filesystem.readFile(file)) as {
          node: string;
          environment: Environment;
        })
      : { node, environment: plist.EnvironmentVariables ?? {} };
    this.startedNodes.push(saved.node);
    job.environment = saved.environment;
    job.launched = launched;
    await this.onStart(saved.environment);
    job.pid = this.#nextPid;
    this.#nextPid += 1;
    if (!(await this.answers(saved.environment))) return answer(0);
    job.socket = `${dirname(plist.StandardOutPath)}/daemon.sock`;
    await this.filesystem.writeFileAtomic(job.socket, "");
    return answer(0);
  }
}
