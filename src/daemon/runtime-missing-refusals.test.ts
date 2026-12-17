import { describe, expect, it } from "vitest";

import { buildCliEnvironment, type CliEnvironment, runCli } from "../cli/index.js";
import type { Driver, DriverDevice } from "../driver-api/index.js";
import { createAndroidPlatformDriver } from "../drivers/android/index.js";
import { createRedroidBackend } from "../drivers/android/redroid/index.js";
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
import type { GatewayDownloads } from "../core/config/index.js";
import { DispatchError } from "../dispatch/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import type { ProcessHandle, ProcessResult, ProcessRunner } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeDaemonLauncher } from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { classifyError } from "./error-code.js";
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
const REDROID_34 = "redroid/redroid:14.0.0_64only-240527";
const ANDROID_36 = "system-images;android-36;google_apis;arm64-v8a";

type Image = readonly [level: string, tag: string];

/** why: the SDK and the Docker engine of one worker, answering by what is installed and what is offered, however often and in whatever order they are asked: an install supplies only a package that is offered, as `sdkmanager` and `docker pull` do. */
class FakedHost implements ProcessRunner {
  readonly supplied: string[] = [];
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
    if (!SDK_OFFERS.includes(name)) return failed(`Warning: Failed to find package '${name}'\n`);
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

function adbAnswer(args: readonly string[]): ProcessResult | undefined {
  const [verb, name = ""] = args;
  if (verb === "connect") return ok(`connected to ${name}\n`);
  if (args.includes("sys.boot_completed")) return ok("1\n");
  return args.includes("pm") ? ok("package:/system/framework\n") : undefined;
}

const admin = session({ principal: "operator", role: "admin" });

/** why: a worker's dispatcher over the real Android platform driver, its emulator and Redroid backends both running, on a faked SDK and engine. */
async function worker(
  installed: readonly Image[],
  engineImages: readonly string[],
  downloadsPolicy?: "never",
) {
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
    ...(downloadsPolicy === undefined ? {} : { downloadsPolicy }),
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
  /** why: set where the message carries an install command: the package running that command supplies. */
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
    name: "redroid, model, a level Redroid has no image of",
    installed: [GOOGLE_34],
    engine: [REDROID_34],
    request: { ...redroid, model: "Pixel 8", osVersion: "36" },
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

/** why: a gateway's dispatcher fronting these workers: each view holds the catalog and the `downloads` the worker itself reports, and the `lease.request` and `component.install` it forwards reach that worker's own dispatcher over an uplink session, so a routed row reads the worker's answer. */
async function fleetOver(workers: Readonly<Record<string, Worker>>, downloads?: GatewayDownloads) {
  const gateway = gatewayHarness(downloads === undefined ? {} : { downloads });
  for (const [workerId, { dispatcher }] of Object.entries(workers)) {
    const link = new ScriptedWorkerClient();
    link.installComponentHandler = async (input) =>
      overTheUplink(dispatcher.dispatch("component.install", input, uplink));
    link.requestLease = async (input, options = {}) =>
      overTheUplink(
        dispatcher.dispatch("lease.request", input, {
          ...uplink,
          ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
        }),
      );
    gateway.directory.add(workerId, link);
    connectWorker(gateway.workers, workerId, { platform: "android" });
    const { platforms } = await dispatcher.dispatch("catalog.get", {}, admin);
    const config = await dispatcher.dispatch("config.get", {}, admin);
    gateway.workers.refresh(workerId, {
      catalog: platforms,
      downloads: { policy: config.downloads.policy, timeoutMs: config.downloads.timeoutMs },
    });
  }
  return gateway.dispatcher;
}

const gatewayOver = async (built: Worker) => fleetOver({ wrk_a: built });

type Gateway = Awaited<ReturnType<typeof gatewayOver>>;

const COMMAND = /simlock( --gateway)? component install (\S+) (\S+)( --worker \S+)?/;

type CliClient = Awaited<ReturnType<CliEnvironment["connectAdmin"]>>;

/** why: the install command a message gives, run as a user would type it: through the CLI's own parser and command, against the daemon that gave it. */
async function runCommand(command: string, built: Worker, gateway: Gateway | undefined) {
  const printed = { stderr: "", stdout: "" };
  // why: `component install` calls nothing else on its client, so the CLI gets these three over the dispatchers and no connection.
  const client: Pick<CliClient, "close" | "installComponent" | "installComponentOnWorkers"> = {
    close: async () => undefined,
    installComponent: async (input) => built.dispatcher.dispatch("component.install", input, admin),
    installComponentOnWorkers: async (input) => {
      if (gateway === undefined) throw new Error("no gateway fronts this worker");
      return gateway.dispatch("worker.install-component", input, gatewaySession());
    },
  };
  const environment = buildCliEnvironment(
    {
      clock: new FakeClock(0),
      daemonHome: {
        dataDirectory: "/simlock",
        gatewayPresent: gateway !== undefined,
        role: "worker",
      },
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
  const exit = await runCli(command.split(" ").slice(1), {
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

/** why: the command a message gives is run, and must supply exactly one offered package. */
async function commandBreaks(command: string, built: Worker, gateway: Gateway | undefined) {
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
  const breaks = wordingBreaks(row, message);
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
  it("grants a Redroid lease whose image the engine holds, and refuses every lease whose runtime is missing or unfit, on a worker or through a gateway, with RUNTIME_MISSING, a message with no empty word that names the platform and the version asked for, and no version where none was asked for, an install command (where it gives one) that the CLI runs to supply one offered package, the package the command supplies where the message gives a command, the whole message where a row names it (two remedies as two choices, never one explaining the other), and a component field that the command names or that `component install` supplies", async () => {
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
      verdicts.push({
        row: row.name,
        code: classifyError(refusal) ?? (refusal as { readonly code?: unknown }).code,
        ...(await breaksOf(row, refusal, built, gateway)),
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
});

const DISABLED = '(downloads are disabled by configuration: downloads.policy is "never")';

/** why: under `downloads.policy: "never"` the worker refuses `component.install` itself (ADR 0010 §4), so a refusal that names that command gives advice nobody can follow there. */
const underNever: readonly { readonly row: string; readonly message: string }[] = [
  {
    row: "emulator, model, exact level not installed",
    message: `No installed system image fits Pixel 9 at Android 36: Android 36 is not installed ${DISABLED}`,
  },
  {
    row: "emulator, class, exact level not installed",
    message: `Runtime missing for android 36 ${DISABLED}`,
  },
  {
    row: "emulator, class, level installed only as an automated test device image",
    message: `Runtime missing for android 36: only images that need their image tag named fit; list them with simlock catalog and pass --image-tag ${DISABLED}`,
  },
  {
    row: "redroid, model, exact level whose image is missing",
    message: `Runtime missing for android 34 ${DISABLED}`,
  },
  {
    row: "redroid, class, exact level whose image is missing",
    message: `Runtime missing for android 34 ${DISABLED}`,
  },
];

describe("RUNTIME_MISSING refusals of an Android lease under downloads.policy never", () => {
  it("refuses a lease whose runtime is missing, in each row of `underNever`, with RUNTIME_MISSING and a message that ends with the policy as its reason and names no component install, which the worker refuses", async () => {
    const verdicts = [];
    for (const { row: name } of underNever) {
      const row = rows.find((candidate) => candidate.name === name);
      if (row === undefined) throw new Error(`no row is named ${name}`);
      const built = await worker(row.installed, row.engine ?? [], "never");
      const request = { noWait: true, platform: "android", requesterId: "a", ...row.request };
      const refusal: unknown = await built.dispatcher
        .dispatch("lease.request", request, session())
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      verdicts.push({
        row: name,
        code: classifyError(refusal),
        message: refusal instanceof Error ? refusal.message : "granted",
      });
    }

    expect(verdicts).toEqual(
      underNever.map(({ row, message }) => ({ row, code: "RUNTIME_MISSING", message })),
    );
  });
});

const NO_DOWNLOADS =
  "Runtime missing for android 36: downloads are disabled on every worker that could run it";

/** why: a worker whose `downloads.policy` is `never` refuses every install (ADR 0010 §4), and the gateway's view of it says so, so the gateway's own refusal names an install command only on a worker that would run it. */
const gatewayRows: readonly {
  readonly name: string;
  readonly downloads?: GatewayDownloads;
  readonly never: readonly string[];
  readonly others: readonly string[];
  readonly message: string;
  readonly suppliedOn?: string;
}[] = [
  {
    name: "gateway policy never, the one worker that lacks the level has downloads.policy never",
    never: ["wrk_a"],
    others: [],
    message: NO_DOWNLOADS,
  },
  {
    name: "gateway policy never, both workers that lack the level have downloads.policy never",
    never: ["wrk_a", "wrk_b"],
    others: [],
    message: NO_DOWNLOADS,
  },
  {
    name: "gateway policy never, the first worker that lacks the level has downloads.policy never, the second allows downloads",
    never: ["wrk_a"],
    others: ["wrk_b"],
    message:
      "Runtime missing for android 36: this gateway does not let lease requests start installs; an operator can install it with: simlock --gateway component install android 36 --worker wrk_b",
    suppliedOn: "wrk_b",
  },
  {
    name: "gateway policy workers, the one worker that lacks the level has downloads.policy never",
    downloads: { policy: "workers" },
    never: ["wrk_a"],
    others: [],
    message: NO_DOWNLOADS,
  },
];

describe("RUNTIME_MISSING refusals through a gateway of workers whose downloads.policy is never", () => {
  it("refuses a --no-wait lease for a level no worker has installed with RUNTIME_MISSING and a message that names an install command only on a worker whose downloads.policy allows it, which the CLI runs there to supply the level, and otherwise says downloads are disabled on every worker that could run it", async () => {
    const verdicts = [];
    for (const row of gatewayRows) {
      const workers: Record<string, Worker> = {};
      for (const id of row.never) workers[id] = await worker([GOOGLE_34], [], "never");
      for (const id of row.others) workers[id] = await worker([GOOGLE_34], []);
      const gateway = await fleetOver(workers, row.downloads);
      const refusal: unknown = await gateway
        .dispatch(
          "lease.request",
          {
            allowDownload: true,
            model: "Pixel 9",
            noWait: true,
            osVersion: "36",
            platform: "android",
            requesterId: "a",
          },
          gatewaySession({ role: "agent" }),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const message = refusal instanceof Error ? refusal.message : "granted";
      const command = COMMAND.exec(message)?.[0];
      const ran =
        command === undefined
          ? undefined
          : await runCommand(command, Object.values(workers)[0] as Worker, gateway);
      verdicts.push({
        row: row.name,
        code: classifyError(refusal),
        message,
        reason: (refusal as { details?: { reason?: unknown } }).details?.reason,
        ...(ran === undefined ? {} : { commandExits: ran.exit }),
        supplied: Object.fromEntries(
          Object.entries(workers).map(([id, built]) => [id, built.host.supplied]),
        ),
      });
    }

    expect(verdicts).toEqual(
      gatewayRows.map((row) => ({
        row: row.name,
        code: "RUNTIME_MISSING",
        message: row.message,
        reason: "gateway-policy",
        ...(row.suppliedOn === undefined ? {} : { commandExits: 0 }),
        supplied: Object.fromEntries(
          [...row.never, ...row.others].map((id) => [
            id,
            id === row.suppliedOn ? [ANDROID_36] : [],
          ]),
        ),
      })),
    );
  });
});

/** why: what a seed refusal's words get wrong besides the lease's: a version the call never named. */
function unnamedVersionBreaks(row: Row, message: string): string[] {
  if (row.request["osVersion"] !== undefined) return [];
  return /(^|\W)default($|\W)/i.test(message)
    ? [`the message names the version "default": "${message}"`]
    : [];
}

const seedRows: readonly Row[] = [
  {
    name: "seed, model, exact level not installed",
    installed: [GOOGLE_34],
    request: { model: "Pixel 9", osVersion: "36" },
    commandSupplies: ANDROID_36,
  },
  {
    name: "seed, model, no level, nothing installed",
    installed: [],
    request: { model: "Pixel 9" },
  },
  {
    name: "seed, model, range no installed image fits",
    installed: [GOOGLE_34],
    request: { model: "Pixel 9", osVersion: ">=35" },
  },
];

// why: `simlock seed` builds its own RUNTIME_MISSING advice (`dispatcher-seed.ts`), since it never downloads; it names the command to run, so the command is run as a user would type it.
describe("RUNTIME_MISSING refusals of an Android seed", () => {
  it("refuses every seed whose system image is missing with RUNTIME_MISSING, a message with no empty word that names the platform and the version asked for and no version the call did not name, and an install command only when whole, which the CLI runs to supply one offered package", async () => {
    const verdicts = [];
    for (const row of seedRows) {
      const built = await worker(row.installed, []);
      const refusal: unknown = await built.dispatcher
        .dispatch("seed.make", { platform: "android", ...row.request }, admin)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      if (!(refusal instanceof Error)) {
        verdicts.push({ row: row.name, code: "granted", breaks: [] });
        continue;
      }
      const { breaks, ...supplied } = await breaksOf(row, refusal, built, undefined);
      verdicts.push({
        row: row.name,
        code: classifyError(refusal),
        breaks: [...breaks, ...unnamedVersionBreaks(row, refusal.message)],
        ...supplied,
      });
    }

    expect(verdicts).toEqual(
      seedRows.map((row) => ({
        row: row.name,
        code: "RUNTIME_MISSING",
        breaks: [],
        ...(row.commandSupplies === undefined ? {} : { commandSupplies: row.commandSupplies }),
      })),
    );
  });
});
