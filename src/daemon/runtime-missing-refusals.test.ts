import { describe, expect, it } from "vitest";

import { buildCliEnvironment, type CliEnvironment, runCli } from "../cli/index.js";
import { fromWireError } from "../contract/errors/index.js";
import type { GatewayDownloads } from "../core/config/index.js";
import type { Driver, DriverDevice } from "../driver-api/index.js";
import { createAndroidPlatformDriver } from "../drivers/android/index.js";
import { createRedroidBackend } from "../drivers/android/redroid/index.js";
import { recorded } from "../drivers/test-recordings.js";
import {
  ANDROID_SDK_ROOT,
  androidFilesystem,
  binaries,
  createDriver,
  installedImage,
} from "../drivers/android/testing.js";
import {
  connectWorker,
  gatewayHarness,
  gatewaySession,
  ScriptedWorkerClient,
} from "../gateway/testing.js";
import { type ErrorDetailsMap, SimlockError } from "../contract/errors/index.js";
import { DispatchError } from "../dispatch/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import type { ProcessHandle, ProcessResult, ProcessRunner } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeDaemonLauncher } from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { classifyError } from "./error-code.js";
import { errorCode } from "./server-hello.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

// why: the packages the real SDK lists for these levels: API 37 is `android-37.0`, and there is no `android-37`.
const SDK_OFFERS = [
  "system-images;android-34;google_apis;arm64-v8a",
  "system-images;android-35;google_apis;arm64-v8a",
  "system-images;android-36;google_apis;arm64-v8a",
  "system-images;android-37.0;google_apis;arm64-v8a",
];
// why: the tags the Redroid repository publishes for API 31, 33, 34 and 35; it has none for 32 or 36.
const REGISTRY_OFFERS = [
  "redroid/redroid:12.0.0_64only-240527",
  "redroid/redroid:13.0.0_64only-240527",
  "redroid/redroid:14.0.0_64only-240527",
  "redroid/redroid:15.0.0_64only-250627",
];
const REDROID_31 = "redroid/redroid:12.0.0_64only-240527";
const REDROID_34 = "redroid/redroid:14.0.0_64only-240527";
const REDROID_35 = "redroid/redroid:15.0.0_64only-250627";
const ANDROID_36 = "system-images;android-36;google_apis;arm64-v8a";

type Image = readonly [level: string, tag: string];

/** why: the SDK and the Docker engine of one worker, answering by what is installed and what is offered, however often and in whatever order they are asked: an install supplies only a package that is offered, as `sdkmanager` and `docker pull` do. */
class FakedHost implements ProcessRunner {
  readonly supplied: string[] = [];
  /** why: packages whose download breaks part way, as `sdkmanager` answers when it cannot unpack one. */
  readonly brokenDownloads = new Set<string>();
  readonly #engine: Set<string>;

  constructor(
    private readonly filesystem: MemoryFilesystem,
    engineImages: readonly string[],
  ) {
    this.#engine = new Set(engineImages);
  }

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  spawn(command: string, args: readonly string[]): ProcessHandle {
    const result = this.#answer(command, args);
    return new ScriptedProcessRunner([{ match: { args: [...args], command }, result }]).spawn(
      command,
      args,
    );
  }

  spawnStreaming(command: string, args: readonly string[]): never {
    throw new Error(`the faked host streams no process: ${command} ${args.join(" ")}`);
  }

  #answer(command: string, args: readonly string[]): ProcessResult {
    const answer =
      command === "docker"
        ? this.#docker(args)
        : command === binaries.adb
          ? adbAnswer(args)
          : this.#sdk(command, args);
    if (answer !== undefined) return answer;
    throw new Error(`the faked host has no answer for: ${command} ${args.join(" ")}`);
  }

  #sdk(command: string, args: readonly string[]): ProcessResult | undefined {
    const [verb, name = ""] = args;
    if (command === binaries.avdmanager && verb === "list") return ok("Available devices:\n");
    if (command !== binaries.sdkmanager || verb !== "--install") return undefined;
    if (!SDK_OFFERS.includes(name)) return notFound(command, name);
    if (this.brokenDownloads.has(name)) return brokenDownload(command, name);
    const [, level = "", tag = "", abi = ""] = name.split(";");
    void installedImage(
      this.filesystem,
      `${ANDROID_SDK_ROOT}/system-images/${level}/${tag}/${abi}`,
    );
    this.supplied.push(name);
    return ok();
  }

  #docker(args: readonly string[]): ProcessResult | undefined {
    const [verb = "", name = "", image = ""] = args;
    if (verb === "image" && name === "inspect") {
      return this.#engine.has(image)
        ? ok("sha256:aa 1000\n")
        : failed(`Error response from daemon: No such image: ${image}\n`);
    }
    if (verb === "pull") return this.#pull(name);
    if (verb === "inspect") return ok("running 0 sha256:aa\n");
    return ["create", "ps", "start"].includes(verb) ? ok() : undefined;
  }

  #pull(name: string): ProcessResult {
    if (!REGISTRY_OFFERS.includes(name)) {
      return failed(`Error response from daemon: manifest for ${name} not found\n`);
    }
    this.#engine.add(name);
    this.supplied.push(name);
    return ok();
  }
}

const ok = (stdout = ""): ProcessResult => ({ code: 0, stderr: "", stdout });
const failed = (stderr: string): ProcessResult => ({ code: 1, stderr, stdout: "" });

// why: the one package the recordings hold an `--install` of that the SDK does not offer; its answer is the answer for every other.
const RECORDED_ABSENT = "system-images;android-37;google_apis;arm64-v8a";

/** why: what the real sdkmanager answers `--install` of a package it does not offer, with that package's name in it. */
function notFound(sdkmanager: string, name: string): ProcessResult {
  const answer = recorded(sdkmanager, ["--install", RECORDED_ABSENT]);
  return {
    ...answer,
    stderr: answer.stderr.replaceAll(RECORDED_ABSENT, name),
    stdout: answer.stdout.replaceAll(RECORDED_ABSENT, name),
  };
}

function brokenDownload(sdkmanager: string, name: string): ProcessResult {
  const answer = recorded(sdkmanager, [
    "--install",
    "system-images;android-35;google_apis;arm64-v8a",
  ]);
  return {
    ...answer,
    stderr: answer.stderr.replaceAll("system-images;android-35;google_apis;arm64-v8a", name),
  };
}

function adbAnswer(args: readonly string[]): ProcessResult | undefined {
  const [verb, name = ""] = args;
  if (verb === "connect") return ok(`connected to ${name}\n`);
  if (args.includes("sys.boot_completed")) return ok("1\n");
  return args.includes("pm") ? ok("package:/system/framework\n") : undefined;
}

const admin = session({ principal: "operator", role: "admin" });

/** why: a worker's dispatcher over the real Android platform driver, its emulator and Redroid backends both running, on a faked SDK and engine. */
async function worker(installed: readonly Image[], engineImages: readonly string[]) {
  const clock = new FakeClock(1_000);
  const filesystem = await androidFilesystem({
    images: installed.map(([level, tag]) => [level, tag, "arm64-v8a"]),
  });
  const host = new FakedHost(filesystem, engineImages);
  const emulator = await createDriver(filesystem, host, { clock });
  const driver = createAndroidPlatformDriver({
    backends: [
      { backend: emulator, id: "avd", imageTags: true },
      { backend: createRedroidBackend(emulator.redroidBackendOptions()), id: "redroid" },
    ],
    phones: emulator,
  });
  const { dispatcher } = await buildDispatcher({
    clock,
    engine: { modelPreferences: { android: driver.defaultModels } },
    extraDrivers: [inFakeDeviceData(driver)],
  });
  return { dispatcher, host };
}

/** why: the registry of `buildDispatcher` stores only the fake driver's `{ fakeDeviceId }` for a device, so a device the real driver made keeps its own data in that one string, and the driver gets it back on every call. */
function inFakeDeviceData(driver: Driver): Driver {
  const packed = <Device extends DriverDevice>(device: Device): Device => ({
    ...device,
    driverData: { fakeDeviceId: JSON.stringify(device.driverData) },
  });
  const unpacked = (value: unknown): unknown => {
    const stored = (value as { driverData?: { fakeDeviceId?: unknown } } | null)?.driverData;
    return typeof stored?.fakeDeviceId === "string"
      ? { ...(value as object), driverData: JSON.parse(stored.fakeDeviceId) as unknown }
      : value;
  };
  return new Proxy(driver, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      const call = (...args: unknown[]): unknown => member.apply(target, args.map(unpacked));
      return key === "provision" || key === "makeReady"
        ? async (...args: unknown[]) => packed((await call(...args)) as DriverDevice)
        : call;
    },
  });
}

interface Row {
  readonly name: string;
  readonly installed: readonly Image[];
  readonly engine?: readonly string[];
  readonly request: Readonly<Record<string, unknown>>;
  readonly through?: "gateway";
  /** why: set where the message must say why nothing was installed: words it holds. */
  readonly says?: string;
  /** why: set where the user docs promise the message carries an install command: the package running that command supplies; `nothing` where no download makes the model fit the level, so the message gives no command. */
  readonly commandSupplies?: string;
  /** why: set where the words themselves were wrong once: the whole message the refusal gives. */
  readonly message?: string;
}

const GOOGLE_34: Image = ["34", "google_apis"];
const avd = { requires: ["avd"] } as const;
const redroid = { requires: ["redroid"] } as const;

const rows: readonly Row[] = [
  {
    name: "emulator, model, exact level not installed",
    installed: [GOOGLE_34],
    request: { ...avd, model: "Pixel 9", osVersion: "36" },
  },
  {
    name: "emulator, model, no level, nothing installed",
    installed: [],
    request: { ...avd, model: "Pixel 9" },
  },
  {
    name: "emulator, model, level installed but outside the model's range",
    installed: [GOOGLE_34],
    request: { ...avd, model: "Pixel 9", osVersion: "34" },
  },
  {
    name: "emulator, model, level not installed and outside the model's range",
    installed: [["35", "google_apis"]],
    request: { ...avd, model: "Pixel 9", osVersion: "34" },
  },
  {
    name: "emulator, model, level installed only as an automated test device image",
    installed: [GOOGLE_34, ["36", "aosp_atd"]],
    request: { ...avd, model: "Pixel 9", osVersion: "36" },
  },
  {
    name: "emulator, model, image tag not installed for the level",
    installed: [GOOGLE_34, ["36", "google_apis"]],
    request: { ...avd, imageTag: "aosp_atd", model: "Pixel 9", osVersion: "36" },
  },
  {
    name: "emulator, model, image tag not installed for a bare 37",
    installed: [GOOGLE_34, ["37.0", "google_apis"]],
    request: { ...avd, imageTag: "aosp_atd", model: "Pixel 9", osVersion: "37" },
  },
  {
    name: "emulator, model, image tag installed but unfit for the model",
    installed: [GOOGLE_34, ["34", "aosp_atd"]],
    request: { ...avd, imageTag: "aosp_atd", model: "Pixel 9", osVersion: "34" },
  },
  {
    name: "emulator, model, image tag with no level, tag not installed",
    installed: [GOOGLE_34],
    request: { ...avd, imageTag: "aosp_atd", model: "Pixel 9" },
  },
  {
    name: "emulator, class, exact level not installed",
    installed: [GOOGLE_34],
    request: { ...avd, class: "phone", osVersion: "36" },
    commandSupplies: ANDROID_36,
  },
  {
    name: "emulator, class, exact level not installed and outside the first preferred model's range",
    installed: [["36", "google_apis"]],
    request: { ...avd, class: "phone", osVersion: "34" },
    commandSupplies: "system-images;android-34;google_apis;arm64-v8a",
  },
  {
    name: "emulator, class, no level, nothing installed",
    installed: [],
    request: { ...avd, class: "phone" },
  },
  {
    name: "emulator, class auto, no level, nothing installed",
    installed: [],
    request: { ...avd, class: "auto" },
  },
  {
    name: "emulator, class, exact level with an image tag not installed",
    installed: [GOOGLE_34],
    request: { ...avd, class: "phone", imageTag: "aosp_atd", osVersion: "34" },
  },
  {
    name: "emulator, class, level installed only as an automated test device image",
    installed: [GOOGLE_34, ["36", "aosp_atd"]],
    request: { ...avd, class: "phone", osVersion: "36" },
    commandSupplies: ANDROID_36,
    message:
      "Runtime missing for android 36: only images that need their image tag named fit; list them with simlock catalog and pass --image-tag, or install it with simlock component install android 36",
  },
  {
    name: "redroid, model, exact level whose image is missing",
    installed: [GOOGLE_34],
    request: { ...redroid, model: "Pixel 8", osVersion: "34" },
    commandSupplies: REDROID_34,
  },
  {
    name: "redroid, model, no level, no image",
    installed: [GOOGLE_34],
    request: { ...redroid, model: "Pixel 8" },
    commandSupplies: REDROID_35,
  },
  {
    name: "redroid, model, no level, no image, downloads allowed",
    installed: [GOOGLE_34],
    request: { ...redroid, allowDownload: true, model: "Pixel 8" },
    commandSupplies: REDROID_35,
  },
  {
    name: "redroid, model, no level, only a level below the model's range installed, downloads allowed",
    installed: [GOOGLE_34],
    engine: [REDROID_31],
    request: { ...redroid, allowDownload: true, model: "Pixel 8" },
    commandSupplies: REDROID_35,
  },
  {
    name: "redroid, model, a level Redroid has no image of",
    installed: [GOOGLE_34],
    engine: [REDROID_34],
    request: { ...redroid, model: "Pixel 8", osVersion: "36" },
  },
  {
    name: "redroid, model, level installed but below the model's range",
    installed: [GOOGLE_34],
    engine: [REDROID_31],
    request: { ...redroid, model: "Pixel 8", osVersion: "31" },
    commandSupplies: "nothing",
  },
  {
    name: "redroid, model, level below the model's range, no image",
    installed: [GOOGLE_34],
    request: { ...redroid, model: "Pixel 8", osVersion: "33" },
    commandSupplies: "nothing",
  },
  {
    name: "redroid, model, level below the model's range, no image, downloads allowed",
    installed: [GOOGLE_34],
    request: { ...redroid, allowDownload: true, model: "Pixel 8", osVersion: "33" },
    commandSupplies: "nothing",
  },
  {
    name: "redroid, model, no level, only a level below the model's range installed",
    installed: [GOOGLE_34],
    engine: [REDROID_31],
    request: { ...redroid, model: "Pixel 8" },
    commandSupplies: REDROID_35,
  },
  {
    name: "redroid, class, exact level whose image is missing",
    installed: [GOOGLE_34],
    request: { ...redroid, class: "phone", osVersion: "34" },
    commandSupplies: REDROID_34,
  },
  {
    name: "redroid, class, no level, no image",
    installed: [GOOGLE_34],
    request: { ...redroid, class: "phone" },
  },
  {
    name: "redroid, class, a level Redroid has no image of",
    installed: [GOOGLE_34],
    engine: [REDROID_34],
    request: { ...redroid, class: "phone", osVersion: "36" },
  },
  {
    name: "gateway, model, exact level not installed",
    installed: [GOOGLE_34],
    request: { allowDownload: true, model: "Pixel 9", osVersion: "36" },
    through: "gateway",
    commandSupplies: ANDROID_36,
  },
  {
    name: "gateway, model, exact level not installed, without --allow-download",
    installed: [GOOGLE_34],
    request: { model: "Pixel 9", osVersion: "36" },
    through: "gateway",
    says: "a request without --allow-download starts no install",
    commandSupplies: ANDROID_36,
  },
  {
    name: "gateway, class, exact level not installed, may download",
    installed: [GOOGLE_34],
    request: { allowDownload: true, class: "phone", osVersion: "36" },
    through: "gateway",
    says: "a request for a device class never installs",
    commandSupplies: ANDROID_36,
  },
  {
    name: "gateway, class, exact level not installed",
    installed: [GOOGLE_34],
    request: { class: "phone", osVersion: "36" },
    through: "gateway",
    says: "a request for a device class never installs",
    commandSupplies: ANDROID_36,
  },
  {
    name: "gateway, class, exact level not installed, may download and wait",
    installed: [GOOGLE_34],
    request: { allowDownload: true, class: "phone", noWait: false, osVersion: "36" },
    through: "gateway",
    says: "a request for a device class never installs",
    commandSupplies: ANDROID_36,
  },
  {
    name: "gateway, model, no level, nothing installed",
    installed: [],
    request: { allowDownload: true, model: "Pixel 9" },
    through: "gateway",
  },
  {
    name: "gateway, class, no level, nothing installed",
    installed: [],
    request: { allowDownload: true, class: "phone" },
    through: "gateway",
  },
  {
    name: "gateway, class auto, no level, nothing installed",
    installed: [],
    request: { allowDownload: true, class: "auto" },
    through: "gateway",
  },
  {
    name: "gateway, routed to the worker, redroid, model, exact level whose image is missing",
    installed: [GOOGLE_34],
    request: { ...redroid, allowDownload: true, model: "Pixel 8", osVersion: "34" },
    through: "gateway",
    commandSupplies: REDROID_34,
  },
  {
    name: "gateway, routed to the worker, redroid, model, exact level whose image is missing, a request that may wait",
    installed: [GOOGLE_34],
    request: { ...redroid, allowDownload: true, model: "Pixel 8", noWait: false, osVersion: "34" },
    through: "gateway",
    commandSupplies: REDROID_34,
  },
  {
    name: "gateway, redroid, model, exact level whose image is missing",
    installed: [],
    request: { ...redroid, allowDownload: true, model: "Pixel 8", osVersion: "34" },
    through: "gateway",
    commandSupplies: REDROID_34,
  },
  {
    name: "gateway, redroid, model, exact level whose image is missing, without --allow-download",
    installed: [],
    request: { ...redroid, model: "Pixel 8", osVersion: "34" },
    through: "gateway",
    says: "a request without --allow-download starts no install",
    commandSupplies: REDROID_34,
  },
  {
    name: "gateway, redroid, class, exact level whose image is missing",
    installed: [],
    request: { ...redroid, allowDownload: true, class: "phone", osVersion: "34" },
    through: "gateway",
    says: "a request for a device class never installs",
    commandSupplies: REDROID_34,
  },
  {
    name: "gateway, routed to the worker, redroid, class, no level, no image",
    installed: [GOOGLE_34],
    request: { ...redroid, allowDownload: true, class: "phone" },
    through: "gateway",
  },
];

type Worker = Awaited<ReturnType<typeof worker>>;

const uplink = session({
  isGatewayUplink: true,
  principal: "gateway",
  role: "admin",
  via: "uplink",
});

/** why: the uplink client throws a typed error carrying the `details` the worker sent, and only a `DispatchError` sends any (`server.ts`), so a call the gateway forwards reads as it does on the wire. */
async function overTheUplink<Answer>(answer: Promise<Answer>): Promise<Answer> {
  return answer.catch((error: unknown) => {
    const code = classifyError(error) ?? "INTERNAL";
    const details = error instanceof DispatchError ? error.details : undefined;
    throw new SimlockError(
      code,
      "domain",
      (error as Error).message,
      (details ?? {}) as ErrorDetailsMap[typeof code],
    );
  });
}

/** why: a gateway's dispatcher fronting that worker: its view holds the catalog the worker itself reports, and the `lease.request` and `component.install` it forwards reach the worker's own dispatcher over an uplink session, so a routed row reads the worker's answer. */
async function gatewayOver(
  { dispatcher }: Worker,
  options: {
    readonly downloads?: GatewayDownloads;
    readonly onInstall?: (answer: Promise<unknown>) => void;
  } = {},
) {
  const gateway = gatewayHarness(
    options.downloads === undefined ? {} : { downloads: options.downloads },
  );
  const link = new ScriptedWorkerClient();
  link.installComponentHandler = async (input) => {
    const answer = overTheUplink(dispatcher.dispatch("component.install", input, uplink));
    options.onInstall?.(answer);
    return answer;
  };
  link.requestLease = async (input, options = {}) =>
    overTheUplink(
      dispatcher.dispatch("lease.request", input, {
        ...uplink,
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      }),
    );
  gateway.directory.add("wrk_a", link);
  connectWorker(gateway.workers, "wrk_a", { downloadsTimeoutMs: 1_200_000, platform: "android" });
  const { platforms } = await dispatcher.dispatch("catalog.get", {}, admin);
  gateway.workers.refresh("wrk_a", { catalog: platforms });
  return gateway.dispatcher;
}

type Gateway = Awaited<ReturnType<typeof gatewayOver>>;

const COMMAND = /simlock( --gateway)? component install (\S+) (\S+)( --worker \S+)?/;

type CliClient = Awaited<ReturnType<CliEnvironment["connectAdmin"]>>;

/** why: the install command a message gives, run as a user would type it: through the CLI's own parser and command, against the daemon the command names, which is the gateway with `--gateway` and the worker without, as `resolveDaemonHome` picks it. */
async function runCommand(command: string, built: Worker, gateway: Gateway | undefined) {
  const argv = command.split(" ").slice(1);
  const viaGateway = gateway !== undefined && argv.includes("--gateway");
  const printed = { stderr: "", stdout: "" };
  // why: `component install` calls nothing else on its client, so the CLI gets these three over the dispatchers and no connection.
  const client: Pick<CliClient, "close" | "installComponent" | "installComponentOnWorkers"> = {
    close: async () => undefined,
    // why: the code and message the daemon's socket answers with, as the CLI reads them from the wire.
    installComponent: async (input) =>
      gateway === undefined || !viaGateway
        ? built.dispatcher.dispatch("component.install", input, admin).catch((error: unknown) => {
            throw fromWireError(errorCode(error), (error as Error).message);
          })
        : overTheUplink(gateway.dispatch("component.install", input, gatewaySession())),
    installComponentOnWorkers: async (input) => {
      if (gateway === undefined || !viaGateway) throw new Error("no gateway fronts this worker");
      return overTheUplink(gateway.dispatch("worker.install-component", input, gatewaySession()));
    },
  };
  const environment = buildCliEnvironment(
    {
      clock: new FakeClock(0),
      daemonHome: viaGateway
        ? { dataDirectory: "/simlock/gateway", gatewayPresent: true, role: "gateway" }
        : { dataDirectory: "/simlock", gatewayPresent: gateway !== undefined, role: "worker" },
      filesystem: new MemoryFilesystem(),
      homeDirectory: "/home/operator",
      hostPlatform: "linux",
      ipc: new MemoryIpcTransport(),
      launcher: new FakeDaemonLauncher(),
      runTool: async () => ({ outcome: "not-found" }),
      stderr: { write: (value) => (printed.stderr += value) },
      stdout: { write: (value) => (printed.stdout += value) },
      systemStats: new FakeSystemStats({ cpuCount: 2, totalRamBytes: 2 ** 30 }),
      workingDirectory: "/work",
    },
    {},
  );
  const exit = await runCli(argv, {
    ...environment,
    connectAdmin: async () => client as CliClient,
  });
  return { exit, said: (printed.stdout.trim() || printed.stderr.trim()).split("\n").at(-1) };
}

// why: a worker's refusal carries its component on the error the dispatcher throws, a gateway's in its details.
interface Refusal extends Error {
  readonly component?: string;
  readonly details?: { readonly component?: string };
}

/** why: what the message's own words get wrong: an empty word, a placeholder where no version was asked for, or no platform or version where one was. */
function wordingBreaks(row: Row, message: string): string[] {
  const breaks: string[] = [];
  if (message.split(" ").includes("")) breaks.push(`the message has an empty word: "${message}"`);
  const names = (word: string): boolean =>
    new RegExp(`(^|[^\\w.])${word.replace(".", "\\.")}($|[^\\w.])`, "i").test(message);
  const version = row.request["osVersion"];
  if (/\ba (?=[aeiou])/i.test(message))
    breaks.push(`the message has "a" before a vowel: "${message}"`);
  if (typeof version !== "string") {
    if (names("default")) breaks.push(`the message names the version "default": "${message}"`);
    return breaks;
  }
  if (!names("android")) breaks.push("the message does not name the platform");
  if (!names(version)) breaks.push(`the message does not name the version ${version}`);
  return breaks;
}

/** why: a row that names words the message must hold: why nothing was installed. */
function saysBreaks(row: Row, message: string): string[] {
  return row.says === undefined || message.includes(row.says)
    ? []
    : [`the message does not say "${row.says}": "${message}"`];
}

/** why: the command a message gives is run, and must supply exactly one offered package; without `--gateway` a gateway's user would run it on their own machine. */
async function commandBreaks(command: string, built: Worker, gateway: Gateway | undefined) {
  if (gateway !== undefined && !command.includes(" --gateway ")) {
    return [`through a gateway, \`${command}\` has no --gateway`];
  }
  const ran = await runCommand(command, built, gateway);
  if (ran.exit !== 0) return [`\`${command}\` exits ${ran.exit}: ${ran.said}`];
  const supplied = built.host.supplied.length;
  return supplied === 1 ? [] : [`\`${command}\` supplied ${supplied} offered packages`];
}

/** why: a refusal that gives no command still names a component, which `component install` must be able to supply. */
async function componentBreaks(component: string, built: Worker): Promise<string[]> {
  const installed = await built.dispatcher
    .dispatch("component.install", { platform: "android", version: component }, admin)
    .then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
  return installed === undefined && built.host.supplied.length === 1
    ? []
    : [`the refusal's component ${component} cannot be installed: ${installed}`];
}

/** why: with no command in the message, a half-written one is a break, and the component must still be installable by name. */
async function bareAdviceBreaks(message: string, component: string | undefined, built: Worker) {
  const half = message.includes("component install")
    ? ["the message names component install with no whole command"]
    : [];
  return component === undefined ? half : [...half, ...(await componentBreaks(component, built))];
}

/** why: what is wrong with one refusal, as sentences: none for a refusal whose message and advice hold. */
async function breaksOf(row: Row, refusal: Refusal, built: Worker, gateway: Gateway | undefined) {
  const { message } = refusal;
  const component = refusal.component ?? refusal.details?.component;
  const breaks = [...wordingBreaks(row, message), ...saysBreaks(row, message)];
  const command = COMMAND.exec(message);
  if (command === null) {
    breaks.push(...(await bareAdviceBreaks(message, component, built)));
    return row.commandSupplies === undefined ? { breaks } : { breaks, commandSupplies: "nothing" };
  }
  breaks.push(...(await commandBreaks(command[0], built, gateway)));
  if (component !== undefined && command[3] !== component) {
    breaks.push(`the refusal's component is ${component}, the command's is ${command[3]}`);
  }
  if (row.commandSupplies === undefined) return { breaks };
  return { breaks, commandSupplies: built.host.supplied[0] ?? "nothing" };
}

// why: the refusal is built in leasing, the driver API, both Android backends and the gateway, so it is tested where a user meets it: the worker's and the gateway's dispatcher over the real Android platform driver, and the CLI that runs the command the message gives.
describe("RUNTIME_MISSING refusals of an Android lease", () => {
  it("grants a Redroid lease whose image the engine holds, and refuses every lease whose runtime is missing or unfit, on a worker or through a gateway, with RUNTIME_MISSING, a message with no empty word that names the platform and the version asked for, and no version where none was asked for, an install command (where it gives one) that the CLI runs to supply one offered package, the package the docs promise where they promise a command, the whole message where a row names it (two remedies as two choices, never one explaining the other), a component field that the command names or that `component install` supplies, and, through a gateway, a command that carries `--gateway` and a class request's message saying why nothing installed", async () => {
    const control = await worker([GOOGLE_34], [REDROID_34]);
    const granted = await control.dispatcher.dispatch(
      "lease.request",
      { ...redroid, model: "Pixel 8", noWait: true, osVersion: "34", platform: "android" },
      session(),
    );
    expect(granted.device.spec).toMatchObject({ backend: "redroid", osVersion: "34" });

    const verdicts = [];
    for (const row of rows) {
      const built = await worker(row.installed, row.engine ?? []);
      const gateway = row.through === "gateway" ? await gatewayOver(built) : undefined;
      const request = { noWait: true, platform: "android", requesterId: "a", ...row.request };
      const refusal: unknown = await (
        gateway === undefined
          ? built.dispatcher.dispatch("lease.request", request, session())
          : gateway.dispatch("lease.request", request, gatewaySession({ role: "agent" }))
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!(refusal instanceof Error)) {
        verdicts.push({ row: row.name, code: "granted", breaks: [] });
        continue;
      }
      // why: the refused lease itself pulled nothing: what the message's command supplies later is counted after this.
      const pulled = built.host.supplied.map((name) => `the refused lease downloaded ${name}`);
      const judged = await breaksOf(row, refusal, built, gateway);
      verdicts.push({
        row: row.name,
        code: classifyError(refusal) ?? (refusal as { readonly code?: unknown }).code,
        ...judged,
        breaks: [...pulled, ...judged.breaks],
        ...(row.message === undefined ? {} : { message: refusal.message }),
      });
    }

    expect(verdicts).toEqual(
      rows.map((row) => ({
        row: row.name,
        code: "RUNTIME_MISSING",
        breaks: [],
        ...(row.commandSupplies === undefined ? {} : { commandSupplies: row.commandSupplies }),
        ...(row.message === undefined ? {} : { message: row.message }),
      })),
    );
  });
  it("a gateway whose policy lets a lease request install installs a Redroid lease's missing image, not the system image of its level", async () => {
    const built = await worker([], []);
    let relayed!: (install: { readonly answer: Promise<unknown> }) => void;
    const install = new Promise<{ readonly answer: Promise<unknown> }>((resolve) => {
      relayed = resolve;
    });
    const gateway = await gatewayOver(built, {
      downloads: { policy: "workers" },
      onInstall: (answer) => relayed({ answer }),
    });

    void gateway
      .dispatch(
        "lease.request",
        {
          ...redroid,
          allowDownload: true,
          model: "Pixel 8",
          osVersion: "34",
          platform: "android",
          requesterId: "a",
        },
        gatewaySession({ role: "agent" }),
      )
      .catch(() => undefined);
    await (await install).answer.catch(() => undefined);

    expect(built.host.supplied).toEqual([REDROID_34]);
  });
});

// why: ADR 0115 §1: the install a gateway relays for a lease names the model, and the worker checks it on the backend the component serves; the real platform driver is the one whose Redroid ids are no OS version.
describe("component.install that names a model, on a worker running both Android backends", () => {
  it("checks the model on the backend and level the component serves: a Redroid image the model can run is pulled, or answered already installed when the engine holds it, as a system image is, and a model no backend knows is refused before anything downloads", async () => {
    const rows = [
      {
        name: "a system image the model can run, not installed",
        engine: [],
        input: { model: "Pixel 9", version: "36" },
        answer: { component: "36", outcome: "installed", platform: "android", version: "36" },
        supplied: [ANDROID_36],
      },
      {
        name: "a Redroid image with no model",
        engine: [],
        input: { version: "redroid-34" },
        answer: {
          component: "redroid-34",
          outcome: "installed",
          platform: "android",
          version: "redroid-34",
        },
        supplied: [REDROID_34],
      },
      {
        name: "a Redroid image the model can run, not pulled",
        engine: [],
        input: { model: "Pixel 8", version: "redroid-34" },
        answer: {
          component: "redroid-34",
          outcome: "installed",
          platform: "android",
          version: "redroid-34",
        },
        supplied: [REDROID_34],
      },
      {
        name: "a Redroid image the model can run, held by the engine",
        engine: [REDROID_34],
        input: { model: "Pixel 8", version: "redroid-34" },
        answer: {
          component: "redroid-34",
          outcome: "already-installed",
          platform: "android",
          version: "redroid-34",
        },
        supplied: [],
      },
      {
        name: "a Redroid image for a model no backend knows",
        engine: [],
        input: { model: "Pixel 99", version: "redroid-34" },
        answer: "UNKNOWN_MODEL",
        supplied: [],
      },
    ] as const;

    const outcomes = [];
    for (const row of rows) {
      const built = await worker([GOOGLE_34], row.engine);
      const answer: unknown = await built.dispatcher
        .dispatch("component.install", { platform: "android", ...row.input }, uplink)
        .catch((error: unknown) => `${classifyError(error)}: ${(error as Error).message}`);
      outcomes.push({ row: row.name, answer, supplied: built.host.supplied });
    }

    expect(outcomes).toEqual(
      rows.map((row) => ({
        row: row.name,
        answer:
          typeof row.answer === "string"
            ? expect.stringMatching(new RegExp(`^${row.answer}: `))
            : row.answer,
        supplied: row.supplied,
      })),
    );
  });
});

describe("component install of an Android level the SDK has no package of", () => {
  it("installs an offered level, then answers 36.5 and 99, which no SDK package spells, with RUNTIME_MISSING and exit 12, a message naming the level and the package the SDK lacks, and installs nothing", async () => {
    const built = await worker([GOOGLE_34], []);
    const offered = await runCommand("simlock component install android 36", built, undefined);
    expect({ exit: offered.exit, supplied: built.host.supplied }).toEqual({
      exit: 0,
      supplied: [ANDROID_36],
    });

    const answers = [];
    for (const level of ["36.5", "99"]) {
      const { exit, said = "" } = await runCommand(
        `simlock component install android ${level}`,
        built,
        undefined,
      );
      answers.push({ level, exit, said: JSON.parse(said) as unknown });
    }

    expect({ answers, supplied: built.host.supplied }).toEqual({
      answers: ["36.5", "99"].map((level) => ({
        level,
        exit: 12,
        said: {
          error: {
            code: "RUNTIME_MISSING",
            message: expect.stringMatching(
              new RegExp(
                `^Android ${level.replace(".", "\\.")} has no system image to install: the Android SDK offers no package system-images;android-${level.replace(".", "\\.")}(\\.0)?;google_apis;arm64-v8a$`,
              ),
            ),
          },
        },
      })),
      supplied: [ANDROID_36],
    });
  });
});

describe("lease with --allow-download whose install cannot supply the level", () => {
  it("answers RUNTIME_MISSING naming the level and the package for 36.5 and 99, DOWNLOAD_FAILED for a download that breaks part way, and installs nothing", async () => {
    const built = await worker([GOOGLE_34], []);
    built.host.brokenDownloads.add(ANDROID_36);
    const answers = [];
    for (const osVersion of ["36.5", "99", "36"]) {
      const refusal: unknown = await built.dispatcher
        .dispatch(
          "lease.request",
          {
            allowDownload: true,
            model: "Pixel 9",
            noWait: true,
            osVersion,
            platform: "android",
            requesterId: "a",
          },
          session(),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      answers.push({
        osVersion,
        code: refusal instanceof Error ? classifyError(refusal) : "granted",
        message: refusal instanceof Error ? refusal.message : "",
      });
    }

    expect({ answers, supplied: built.host.supplied }).toEqual({
      answers: [
        {
          osVersion: "36.5",
          code: "RUNTIME_MISSING",
          message: expect.stringMatching(
            /^Android 36\.5 has no system image to install: the Android SDK offers no package system-images;android-36\.5(\.0)?;google_apis;arm64-v8a$/,
          ),
        },
        {
          osVersion: "99",
          code: "RUNTIME_MISSING",
          message: expect.stringMatching(
            /^Android 99 has no system image to install: the Android SDK offers no package system-images;android-99(\.0)?;google_apis;arm64-v8a$/,
          ),
        },
        {
          osVersion: "36",
          code: "DOWNLOAD_FAILED",
          message: expect.stringMatching(/Run the command again\.$/),
        },
      ],
      supplied: [],
    });
  });
});
