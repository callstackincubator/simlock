// why: a Mac as `simlock setup` meets it: the real service manager over `FakeLaunchd`, and a worker
// that, like the real one, looks for its tools once, when it starts, with the variables it is given.
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";

import type { DoctorReport, StatusGetOutput } from "../admin/index.js";
import type { ToolOutcome } from "../instructions/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { IpcError } from "../ports/link/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import {
  LaunchdServiceManager,
  serviceDefinition,
  type ServiceDefinition,
  type ServiceManager,
} from "../ports/service/index.js";
import { FakeLaunchd, SkippingClock } from "../ports/service/testing.js";
import { runCli, type CliEnvironment } from "./index.js";
import { EMPTY_STATUS, fakeClient, outputCapture } from "./test-index.js";

export const HOME = "/Users/me";
const ROOT = join(HOME, ".simlock");
const PROJECT = "/work/project";
export const LOGIN_PLIST = join(
  HOME,
  "Library",
  "LaunchAgents",
  "com.callstack.simlock.worker.plist",
);
export const BOOT_PLIST = "/Library/LaunchDaemons/com.callstack.simlock.worker.u501.plist";
export const NODE = "/opt/node/bin/node";
export const MAIN = "/opt/simlock/dist/daemon/main.js";

export interface MacOptions {
  /** why: false is a checkout with no launcher built, whose plist holds the variables itself, so a changed folder changes a file of root. */
  readonly launcher?: boolean;
  readonly shell?: Record<string, string>;
  readonly manager?: ServiceManager;
  readonly fromNpx?: boolean;
  readonly gatewayOnly?: boolean;
  readonly runtimes?: readonly string[];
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
  /** why: runs when a command asks the worker to stop. */
  onStop: () => void = () => undefined;
  /** why: runs while the check of the machine waits for the worker's answer. */
  onDoctor: () => Promise<void> = async () => undefined;
  /** why: how many connections to the worker were closed. */
  closed = 0;
  /** why: runs when setup starts a coding agent's own command. */
  onTool: () => void = () => undefined;
  toolAnswer: ToolOutcome = { outcome: "exited", code: 0, stderr: "" };
  readonly toolRuns: string[] = [];
  /** why: the Android folder each start of the worker was given, in order. */
  readonly startedWith: (string | undefined)[] = [];
  user = "me";
  windowSettings: readonly string[] = [];
  #spawned = false;
  #android = false;

  private constructor(readonly options: MacOptions) {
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

  async #lookForTools({ ANDROID_HOME }: Readonly<Record<string, string>>): Promise<void> {
    this.startedWith.push(ANDROID_HOME);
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

  #client() {
    const status = {
      ...EMPTY_STATUS,
      leases: this.leases,
      ...this.status,
    } as unknown as StatusGetOutput;
    const versions = this.options.runtimes ?? [];
    return fakeClient({
      getStatus: async () => status,
      runDoctor: async () => {
        await this.onDoctor();
        return this.#doctor();
      },
      close: async () => void (this.closed += 1),
      listComponents: async () => ({
        components: versions.map((version) => ({
          platform: "ios" as const,
          version,
          installedBySimlock: false,
          devices: 0,
          foreignDevices: 0,
        })),
      }),
      updateDaemon: async () => ({ update: null }) as never,
      stopDaemon: async () => {
        this.onStop();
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
      signals: this.signals as unknown as CliEnvironment["signals"],
      hostPlatform: manager.manager === "launchd" ? "darwin" : "linux",
      filesystem: this.filesystem,
      homeDirectory: HOME,
      workingDirectory: PROJECT,
      daemonHome: this.options.gatewayOnly
        ? { role: "gateway", dataDirectory: join(ROOT, "gateway"), gatewayPresent: true }
        : { role: "worker", dataDirectory: ROOT, gatewayPresent: false },
      adminTokenFromEnv: this.adminToken,
      connectExistingAdmin: async (resolveCredential) => {
        await resolveCredential();
        if (!(await this.running()))
          throw new IpcError("endpoint-not-found", "No daemon", undefined);
        return this.#client();
      },
      connectAdmin: async (resolveCredential) => {
        await resolveCredential();
        // why: a service that was just loaded has started the worker by itself.
        if (!(await this.running())) await this.#start();
        if (this.startFails !== undefined) throw this.startFails;
        return this.#client();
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
        fromNpx: this.options.fromNpx ?? false,
        definition: async () => this.definition(),
      },
    };
  }

  async run(argv: readonly string[], terminal?: FakeTerminal): Promise<Visit> {
    const output = outputCapture();
    const code = await runCli(argv, output.environmentWith(this.#environment(terminal)));
    return {
      code,
      stdout: output.stdout,
      stderr: output.stderr,
      terminal: terminal ?? new FakeTerminal(),
    };
  }

  /** why: a person at a terminal, who answers each question as it comes. */
  visit(...answers: readonly ScriptedAnswer[]): Promise<Visit> {
    return this.run(["setup"], new FakeTerminal(answers));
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
