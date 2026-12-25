// why: a Mac as `simlock setup` meets it: the real service manager over `FakeLaunchd`, and a worker
// that, like the real one, looks for its tools once, when it starts, with the variables it is given.
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";

import type { ComponentAvailableOutput, DoctorReport, StatusGetOutput } from "../admin/index.js";
import type { ToolOutcome } from "../instructions/index.js";
import {
  type Config,
  checkConfigFile,
  createLiveSettings,
  loadConfig,
  readConfigWithText,
  redactConfig,
  saveConfigFile,
} from "../core/config/index.js";
import { createConfigSettings, type Settings } from "../daemon/settings.js";
import { FakeClock } from "../ports/clock/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { FakeStdinLine, FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { IpcError } from "../ports/link/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import {
  LaunchdServiceManager,
  serviceDefinition,
  type ServiceDefinition,
  type ServiceManager,
} from "../ports/service/index.js";
import { FakeLaunchd, SkippingClock } from "../ports/service/testing.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { runCli, type CliEnvironment } from "./index.js";
import { EMPTY_STATUS, fakeClient, gibibyte, outputCapture } from "./test-index.js";

export const HOME = "/Users/me";
const ROOT = join(HOME, ".simlock");
export const CONFIG = join(ROOT, "config.json");
const PROJECT = "/work/project";
export const USE = "How will you use";
export const LOGIN_PLIST = join(
  HOME,
  "Library",
  "LaunchAgents",
  "com.callstack.simlock.worker.plist",
);
export const BOOT_PLIST = "/Library/LaunchDaemons/com.callstack.simlock.worker.u501.plist";
export const NODE = "/opt/node/bin/node";
export const MAIN = "/opt/simlock/dist/daemon/main.js";

type GatewayStatus = NonNullable<StatusGetOutput["gateway"]>;
/** why: what a gateway makes of a worker with this token, so many ms after the worker started. `undefined` is a worker too old to say. Without a `since`, the worker has had this state since it started. */
export type TestGateway = (
  token: string,
  upMs: number,
) => (Omit<GatewayStatus, "since"> & { readonly since?: number }) | undefined;

export interface MacOptions {
  /** why: false is a checkout with no launcher built, whose plist holds the variables itself, so a changed folder changes a file of root. */
  readonly launcher?: boolean;
  readonly shell?: Record<string, string>;
  readonly manager?: ServiceManager;
  readonly fromNpx?: boolean;
  readonly gatewayOnly?: boolean;
  readonly runtimes?: readonly string[];
}

/** why: the id this machine's worker has for a gateway. */
export const WORKER_ID = "wrk_this-machine";

/** why: the gateway beside the worker, in `test-setup-gateway.ts`. */
export interface SecondDaemon {
  readonly present: () => Promise<boolean>;
  /** why: the environment of a command that reaches the gateway, and of one that reaches the worker beside it. */
  readonly environment: (base: CliEnvironment) => CliEnvironment;
  readonly worker: (base: CliEnvironment) => CliEnvironment;
}

export interface Visit {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly terminal: FakeTerminal;
}

export class TestMac {
  readonly filesystem = new MemoryFilesystem();
  readonly launchd = new FakeLaunchd(this.filesystem);
  readonly manager: ServiceManager;
  shell: Record<string, string>;
  leases: { id: string }[] = [];
  /** why: what else the worker says of itself. */
  status: object = {};
  /** why: the Node and the copy of Simlock that run the command, which need not be the service's. */
  node = NODE;
  main = MAIN;
  /** why: whether the copy that runs is in npm's npx cache, and the copies it can go on in. */
  fromNpx: boolean;
  copy: CliEnvironment["copy"];
  /** why: empty is a person with no admin token, whom each command tells so. */
  adminToken = "admin-token";
  /** why: a worker that is given this Android folder never answers. */
  diesWith: string | undefined;
  updating: { readonly to: string } | undefined;
  /** why: whether the helper of a restart still runs, at each look. */
  restarts: () => boolean = () => false;
  readonly clock = new FakeClock(0);
  /** why: other programs send these to the command. */
  readonly signals = new EventEmitter();
  /** why: the streams of a real terminal, in place of the ones a visit collects. */
  output: CliEnvironment["stderr"] | undefined;
  /** why: a worker that answers and is not ready within the limit. */
  startFails: Error | undefined;
  /** why: false is a worker that answers and does not say which one it is. */
  saysWho = true;
  /** why: runs when a command asks the worker to stop. */
  onStop: () => void = () => undefined;
  /** why: runs while the check of the machine waits for the worker's answer. */
  onDoctor: () => Promise<void> = async () => undefined;
  /** why: what the worker says that could be installed. */
  offers: ComponentAvailableOutput["platforms"] = [];
  listFails: Error | undefined;
  /** why: each install the worker was asked for, in order. */
  readonly installs: string[] = [];
  /** why: runs before the first progress of an install, while the worker looks for the version and its size. */
  onLookup: (name: string) => Promise<void> = async () => undefined;
  /** why: runs while a version is downloaded. A stopped setup does not wait for it, and "there" is one that needed no download. */
  onInstall: (
    name: string,
    progress: (fraction: number) => void,
  ) => Promise<"there" | undefined | void> = async () => undefined;
  /** why: the connection, counted from 1, at which the worker takes the socket and never answers. */
  silentAt: number | undefined;
  connections = 0;
  /** why: such connections that are still open, each of which keeps a real process. */
  unanswered = 0;
  onSilence: () => void = () => undefined;
  /** why: from here on the worker takes what is sent and answers nothing: a connection of a command that only looks (counted from 1), the request to stop, its own end after that request, and the start of the next one. */
  silentFrom: number | "stop" | "end" | "start" | undefined;
  looks = 0;
  /** why: the connection, counted from 1, from which on the worker takes every one and answers none, as a process that hangs does. */
  hangsFrom: number | undefined;
  dials = 0;
  #stays = false;
  /** why: how many connections to the worker were closed. */
  closed = 0;
  /** why: runs when setup starts a coding agent's own command. */
  onTool: () => void = () => undefined;
  toolAnswer: ToolOutcome = { outcome: "exited", code: 0, stderr: "" };
  readonly toolRuns: string[] = [];
  /** why: the Android folder each start of the worker was given, in order. */
  readonly startedWith: (string | undefined)[] = [];
  /** why: how a worker of a release with no protocol in common answers every call but a stop. */
  refuses: Error | undefined;
  user = "me";
  /** why: the gateways there are, by address. */
  readonly gateways = new Map<string, TestGateway>();
  /** why: each gateway state a worker told, with the address and token it ran on. */
  readonly told: string[] = [];
  /** why: how many of the next starts are lost to a daemon another command had launched on the settings of the one that stopped. */
  racers = 0;
  /** why: runs when a change of the settings has reached the worker, before its answer. */
  onSettings: () => void | Promise<void> = () => undefined;
  /** why: runs at each start of the worker, before it answers. */
  onStart: () => void = () => undefined;
  second: SecondDaemon | undefined;
  stdin: FakeStdinLine = new FakeStdinLine("");
  #config: Config | undefined;
  #startedAt = 0;
  windowSettings: readonly string[] = [];
  #spawned = false;
  #android = false;

  private constructor(readonly options: MacOptions) {
    this.fromNpx = options.fromNpx ?? false;
    this.launchd.onStart = (environment) => this.#lookForTools(environment);
    this.launchd.answers = async ({ ANDROID_HOME }) =>
      this.diesWith === undefined || ANDROID_HOME !== this.diesWith;
    this.shell = { PATH: "/usr/bin", ...options.shell };
    this.manager =
      options.manager ??
      new LaunchdServiceManager({
        runner: this.launchd,
        filesystem: this.filesystem,
        uid: 501,
        clock: new SkippingClock(),
      });
  }

  static async create(options: MacOptions = {}): Promise<TestMac> {
    const mac = new TestMac(options);
    for (const folder of [PROJECT, join(HOME, ".claude"), "/sdk/old", "/sdk/new", "/jdk"]) {
      await mac.filesystem.mkdirp(folder);
    }
    await mac.put(NODE);
    await mac.put(MAIN);
    if (options.launcher !== false) {
      await mac.put("/opt/simlock/dist/bin/Simlock.app/Contents/MacOS/simlock-daemon", "program");
    }
    return mac;
  }

  async put(path: string, contents = ""): Promise<void> {
    await this.filesystem.mkdirp(dirname(path));
    await this.filesystem.writeFileAtomic(path, contents);
  }

  definition(): ServiceDefinition {
    return serviceDefinition({
      manager: this.manager.manager,
      role: "worker",
      root: ROOT,
      dataDirectory: ROOT,
      home: HOME,
      nodePath: this.node,
      mainPath: this.main,
      env: this.shell,
    });
  }

  get #jobs(): readonly string[] {
    const { name } = this.definition();
    return [`gui/501/${name}`, `system/${name}.u501`];
  }

  /** why: a worker that runs without a service. */
  get spawned(): boolean {
    return this.#spawned;
  }

  /** why: as the CLI sees it: a daemon that gave up its socket is gone, also while its process ends. */
  async running(): Promise<boolean> {
    return this.#spawned || (await this.filesystem.exists(join(ROOT, "daemon.sock")));
  }

  async #start(): Promise<void> {
    if ((await this.manager.state(this.definition())).state === "installed") {
      await this.manager.start(this.definition());
      if (await this.running()) return;
      // why: a fake manager starts nothing, so the test's own worker stands for the service's.
      if (this.options.manager === undefined) throw new Error("The worker did not start");
    }
    this.#spawned = true;
    await this.#lookForTools(this.shell);
  }

  get #layers() {
    return {
      role: "worker" as const,
      systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
    };
  }

  /** why: a worker reads its settings once, when it starts. */
  async #readConfig(): Promise<void> {
    if (this.racers > 0 && this.#config !== undefined) this.racers -= 1;
    else {
      this.#config = await loadConfig({
        configPath: CONFIG,
        filesystem: this.filesystem,
        ...this.#layers,
      });
    }
    this.#startedAt = this.clock.now();
    this.onStart();
  }

  /** why: the real settings of a worker, which never answer a secret. */
  #settings(config: Config): Settings {
    return createConfigSettings({
      configPath: CONFIG,
      dataDirectory: ROOT,
      eventBus: { emit: (() => undefined) as never },
      filesystem: this.filesystem,
      layerOptions: this.#layers,
      live: createLiveSettings(config),
      logger: new NoopLogger(),
      role: "worker",
      running: config,
      version: "1.2.3",
    });
  }

  #gatewayOf({ gateway: { token = "", url } }: Config): GatewayStatus | undefined {
    if (url === undefined) return undefined;
    const answer = this.gateways.get(url) ?? (() => ({ state: "unreachable" as const }));
    const status = answer(token, this.clock.now() - this.#startedAt);
    this.told.push(`${url} ${token} ${status?.state ?? "nothing"}`);
    return status === undefined ? undefined : { since: this.#startedAt, ...status };
  }

  /** why: the settings file as a person would read it, `undefined` when there is none. */
  async config(): Promise<Record<string, unknown> | undefined> {
    if (!(await this.filesystem.exists(CONFIG))) return undefined;
    return JSON.parse(await this.filesystem.readFile(CONFIG)) as Record<string, unknown>;
  }

  /** why: the state the running worker has now. */
  gatewayNow(): string | undefined {
    return this.#config === undefined ? undefined : this.#gatewayOf(this.#config)?.state;
  }

  async #lookForTools({ ANDROID_HOME }: Readonly<Record<string, string>>): Promise<void> {
    this.startedWith.push(ANDROID_HOME);
    await this.#readConfig();
    const folder = ANDROID_HOME ?? join(HOME, "Library", "Android", "sdk");
    this.#android = await this.filesystem.exists(folder);
    await this.put(join(ROOT, "instance.json"), "{}");
  }

  #doctor(): DoctorReport {
    if (this.#android) return { findings: [], sources: [] };
    return {
      findings: [
        {
          kind: "prerequisite-missing",
          platform: "android",
          prerequisite: "android-sdk",
          message: "No Android SDK found",
          remedy: "Set ANDROID_HOME to the SDK folder.",
        },
      ],
      sources: [],
    };
  }

  /** why: as a peer that never answers: only the command's own end of the connection ends this. */
  async silence(signal: AbortSignal | undefined): Promise<never> {
    this.unanswered += 1;
    try {
      return await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
        this.onSilence();
      });
    } finally {
      this.unanswered -= 1;
    }
  }

  #hangs(): boolean {
    this.dials += 1;
    return this.hangsFrom !== undefined && this.dials >= this.hangsFrom;
  }

  #client(signal?: AbortSignal) {
    // why: a test that starts no worker of its own talks to one on the defaults.
    const config = this.#config;
    if (config === undefined) throw new Error("No worker has started");
    const settings = this.#settings(config);
    const versions = this.options.runtimes ?? [];
    let letGo: () => void = () => undefined;
    const lost = new Promise<never>((_resolve, reject) => {
      letGo = () => reject(new Error("The connection was closed"));
    });
    lost.catch(() => undefined);
    const answers =
      <In extends unknown[], Out>(call: (...input: In) => Promise<Out>) =>
      async (...input: In): Promise<Out> => {
        if (this.refuses !== undefined) throw this.refuses;
        return call(...input);
      };
    return fakeClient({
      listAvailableComponents: answers(async () => {
        if (this.listFails !== undefined) throw this.listFails;
        return { platforms: [...this.offers] };
      }),
      installComponent: answers(async ({ platform, version }, { onProgress } = {}) => {
        this.installs.push(`${platform} ${version}`);
        await Promise.race([this.onLookup(`${platform} ${version}`), lost]);
        onProgress?.({ stage: "downloading" });
        const exact = await Promise.race([
          this.onInstall(`${platform} ${version}`, (fraction) =>
            onProgress?.({ stage: "downloading", fraction }),
          ),
          lost,
        ]);
        const outcome = exact === "there" ? "already-installed" : "installed";
        const newest = this.offers.find((offer) => offer.platform === platform)?.versions[0];
        const found = version === "latest" ? (newest?.version ?? version) : version;
        return { platform, component: version, outcome, version: found };
      }),
      getStatus: answers(async () => {
        const gateway = this.#gatewayOf(config);
        return {
          ...EMPTY_STATUS,
          leases: this.leases,
          ...(gateway === undefined ? {} : { gateway }),
          ...this.status,
        } as unknown as StatusGetOutput;
      }),
      getConfig: answers(async () => redactConfig(config) as never),
      getSettings: answers(async () => settings.get() as never),
      setSettings: answers(async ({ set = {}, unset = [] }) => {
        const answer = await settings.set({ set, unset }, { via: "socket" } as never);
        await this.onSettings();
        return answer as never;
      }),
      runDoctor: answers(async () => {
        await this.onDoctor();
        return this.#doctor();
      }),
      close: async () => {
        this.closed += 1;
        letGo();
      },
      listComponents: async () => ({
        components: versions.map((version) => ({
          platform: "ios" as const,
          version,
          installedBySimlock: false,
          devices: 0,
          foreignDevices: 0,
        })),
      }),
      listWorkers: answers(
        async () => ({ workers: this.saysWho ? [{ id: WORKER_ID }] : [] }) as never,
      ),
      updateDaemon: async () => ({ update: null }) as never,
      stopDaemon: async () => {
        this.onStop();
        if (this.silentFrom === "stop") return this.silence(signal);
        if (this.silentFrom === "end") {
          this.#stays = true;
          this.onSilence();
          return { stopping: true };
        }
        this.#spawned = false;
        for (const job of this.#jobs) await this.launchd.stopJob(job);
        return { stopping: true };
      },
    });
  }

  #environment(terminal: FakeTerminal | undefined): Partial<CliEnvironment> {
    const { manager } = this;
    return {
      clock: this.clock,
      ...(this.output === undefined ? {} : { stderr: this.output, stdout: this.output }),
      copy: this.copy,
      signals: this.signals as unknown as CliEnvironment["signals"],
      hostPlatform: manager.manager === "launchd" ? "darwin" : "linux",
      filesystem: this.filesystem,
      stdinLine: this.stdin,
      configPath: CONFIG,
      readConfigFile: async () => (await readConfigWithText(this.filesystem, CONFIG)).file,
      validateConfig: async (file, read) => void checkConfigFile(file, this.#layers, read),
      writeConfigFile: async (file, saved) =>
        saveConfigFile(this.filesystem, {
          configPath: CONFIG,
          original: undefined,
          file,
          carried: saved?.carried ?? false,
          version: "1.2.3",
        }),
      homeDirectory: HOME,
      workingDirectory: PROJECT,
      daemonHome: this.options.gatewayOnly
        ? { role: "gateway", dataDirectory: join(ROOT, "gateway"), gatewayPresent: true }
        : { role: "worker", dataDirectory: ROOT, gatewayPresent: false },
      adminTokenFromEnv: this.adminToken,
      sleep: (ms) =>
        this.#stays
          ? new Promise((resolve) => void this.clock.setTimer(ms, () => resolve()))
          : Promise.resolve(),
      connectExistingAdmin: async (resolveCredential, { signal } = {}) => {
        await resolveCredential();
        if (signal?.aborted === true) throw new Error("Aborted");
        if (!(await this.running()))
          throw new IpcError("endpoint-not-found", "No daemon", undefined);
        this.looks += 1;
        if (this.#hangs() || this.looks === this.silentFrom) return this.silence(signal);
        return this.#client(signal);
      },
      connectAdmin: async (resolveCredential, { signal } = {}) => {
        await resolveCredential();
        if (signal?.aborted === true) throw new Error("Aborted");
        this.connections += 1;
        if (this.#hangs() || this.connections === this.silentAt || this.silentFrom === "start") {
          await this.silence(signal);
        }
        // why: a service that was just loaded has started the worker by itself.
        if (!(await this.running())) await this.#start();
        if (this.startFails !== undefined) throw this.startFails;
        return this.#client(signal);
      },
      daemonEndpointPresent: async () => this.running(),
      confirm: async (question) => {
        throw new Error(`asked ${question}`);
      },
      runTool: async (bin, args) => {
        this.toolRuns.push([bin, ...args].join(" "));
        this.onTool();
        return this.toolAnswer;
      },
      terminal,
      service: {
        manager,
        platform: "darwin",
        home: HOME,
        user: () => this.user,
        checkConfig: async () => undefined,
        windowSettings: async () => this.windowSettings,
        updater: async () => this.updating,
        restart: async () => (this.restarts() ? { pid: 7, live: true } : undefined),
        fromNpx: this.fromNpx,
        definition: async () => this.definition(),
      },
    };
  }

  async run(argv: readonly string[], terminal?: FakeTerminal): Promise<Visit> {
    const output = outputCapture();
    const base = output.environmentWith(this.#environment(terminal));
    const code = await runCli(argv, await this.#withSecond(base));
    return {
      code,
      stdout: output.stdout,
      stderr: output.stderr,
      terminal: terminal ?? new FakeTerminal(),
    };
  }

  /** why: a plain `simlock` reaches the worker where one was set up, and else the gateway if there is one. */
  async #withSecond(base: CliEnvironment): Promise<CliEnvironment> {
    const { second } = this;
    if (second === undefined) return base;
    const gatewayPresent = await second.present();
    const known = { ...base, daemonHome: { ...base.daemonHome, gatewayPresent } };
    const worker = second.worker(known);
    const gateway = second.environment(known);
    const reachesGateway =
      gatewayPresent && !(await this.filesystem.exists(join(ROOT, "instance.json")));
    const daemonOf = async (role: "gateway" | "worker"): Promise<CliEnvironment> => ({
      ...(role === "gateway" ? gateway : worker),
      daemonOf,
      // why: the real one is built anew, and what another copy told this process is read once.
      copy: this.copy && { ...this.copy, continued: undefined },
      // why: each daemon's own folder has the token that a command without another one uses.
      readAdminTokenFile: async () => "admin-token",
    });
    return { ...(reachesGateway ? gateway : worker), daemonOf };
  }

  /** why: a person at a terminal who keeps the present use of the machine, and answers each later question as it comes. */
  visit(...answers: readonly ScriptedAnswer[]): Promise<Visit> {
    return this.run(["setup"], new FakeTerminal([[USE, "enter"], ...answers]));
  }

  /** why: every file a setup leaves behind, so "nothing changed" is looked for everywhere. */
  async files(folder = "/"): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const name of await this.filesystem.readdir(folder)) {
      const path = join(folder, name);
      if ((await this.filesystem.stat(path)).kind === "directory") {
        Object.assign(found, await this.files(path));
      } else if (!path.endsWith("daemon.sock")) {
        found[path] = await this.filesystem.readFile(path);
      }
    }
    return found;
  }

  /** why: the variables the installed service gives the worker. */
  async savedVariables(): Promise<Readonly<Record<string, string>> | undefined> {
    return (await this.manager.saved(this.definition()))?.environment;
  }
}

/** why: one stop, sent when a worker or gateway has first gone silent. `withinMs` of fake time is the bound of the claim; "killed" is a signal nobody held, which ends a real process at once. */
export async function stopAtSilence(
  mac: TestMac,
  how: string,
  {
    answers,
    argv,
    withinMs,
  }: {
    readonly argv: readonly string[];
    /** why: absent for a command with no terminal. */
    readonly answers?: readonly ScriptedAnswer[] | undefined;
    readonly withinMs: number;
  },
): Promise<{
  readonly code: number | "killed";
  readonly said: string;
  readonly silences: number;
}> {
  const terminal = answers === undefined ? undefined : new FakeTerminal(answers);
  let silences = 0;
  const killed = new Promise<"killed">((resolve) => {
    mac.onSilence = () => {
      silences += 1;
      if (silences > 1) return;
      setImmediate(() => {
        if (how === "Ctrl-C") terminal?.interrupt();
        else if (!mac.signals.emit(how)) resolve("killed");
      });
    };
  });
  const ended = Promise.race([mac.run(argv, terminal), killed]);
  await advanceUntil(mac.clock, ended, { withinMs, stepMs: 500 });
  const visit = await ended;
  const [code, stderr] = visit === "killed" ? [visit, ""] : [visit.code, visit.stderr];
  const said = `${stderr}${terminal?.screen ?? ""}`
    .replaceAll(/\n│?/g, " ")
    .replaceAll(/\s+/g, " ");
  return { code, said, silences };
}
