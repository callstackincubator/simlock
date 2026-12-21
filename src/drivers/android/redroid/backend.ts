import {
  BackendRejectedError,
  type Driver,
  BootTimeoutError,
  DriverCrashError,
  type DriverCatalogEntry,
  type DriverDevice,
  type DriverReality,
  type ExactDeviceRequest,
  type ObservedDevice,
  RuntimeMissingError,
  UnknownModelError,
  UnsupportedRequestOptionError,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../../driver-api/index.js";
import type { Clock } from "../../../ports/clock/index.js";
import type { IdGenerator } from "../../../ports/ids/index.js";
import type { ProcessRunner } from "../../../ports/process/index.js";
import type { Filesystem } from "../../../ports/filesystem/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../../ports/tcp/index.js";
import type { RedroidDriverData } from "./device-data.js";
import { createRedroidComponents } from "./components.js";
import { CONTAINER_LIST_FORMAT, Docker, parseContainerRows, verifyEngine } from "./docker.js";
import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY, redroidImageTag } from "./images.js";

export { REDROID_IMAGE_TAGS };
export { isRedroidComponent, redroidLevelOf, unknownRedroidComponent } from "./components.js";
export { missingRedroidPrerequisites, type RedroidPrerequisitesOptions } from "./prerequisites.js";
import { missingRedroidImage, noRedroidImage, redroidImageOutOfRange } from "./components.js";
import { apiRangeMisfit } from "../image-fit.js";
import type { DeviceInputFactory } from "../../../driver-api/io/input/index.js";
import type { ScreenCapture } from "../../../driver-api/io/screen/index.js";
import { createAndroidDeviceInput } from "../input/index.js";
import { createAndroidScreenCapture } from "../screen/index.js";
import { emulatorScreenTarget } from "../screen-target.js";
import { createAndroidDeviceTcp, type AndroidDeviceTcp } from "../device-tcp.js";
import { PassthroughRules } from "../passthrough-rules.js";
import { LIBRARY_PROFILES } from "../profiles/index.js";

const PORT_FIRST = 5700;
const PORT_LAST = 5799;
const ADB_TIMEOUT_MS = 10_000;
const BOOT_POLL_MS = 1_000;
const PROBE_TIMEOUT_MS = 1_000;
// why: the estimates agents are told: a restart boot took 6 s and 7 s on Colima (F2), a create is a call to the engine, and a stop gives the container 2 s before the remove.
const PROVISION_ESTIMATE_MS = 2_000;
const BOOT_ESTIMATE_MS = 10_000;
const RECLAIM_ESTIMATE_MS = 3_000;
const INSPECT_FORMAT = "{{.State.Status}} {{.State.ExitCode}} {{.Image}}";

/** why: B29: the Redroid serials simlock's adb server lists as a connected `device`, so a daemon that stops leaves the server while one is up. */
export function connectedRedroidSerials(adbDevices: string): readonly string[] {
  return [...adbDevices.matchAll(/^(127\.0\.0\.1:(\d+))\s+device\s*$/gm)]
    .filter((match) => Number(match[2]) >= PORT_FIRST && Number(match[2]) <= PORT_LAST)
    .map((match) => match[1]!);
}

export {
  isRedroidDriverData,
  readRedroidDeviceData,
  REDROID_DEVICE_DATA_MIGRATION,
  writeRedroidDeviceData,
} from "./device-data.js";

function dataOf(device: DriverDevice): RedroidDriverData {
  return device.driverData as RedroidDriverData;
}

/** why: B18: a Redroid device is a phone or a tablet, so a TV, Wear, automotive or desktop profile is no model of this backend. */
const REDROID_PROFILES = LIBRARY_PROFILES.filter(
  (profile) => profile.deviceClass === "phone" || profile.deviceClass === "tablet",
);

/** why: the levels of `levels` that the model's API range holds, in the order given. */
function levelsInRange(
  profile: (typeof REDROID_PROFILES)[number],
  levels: readonly string[],
): readonly string[] {
  return levels.filter(
    (level) =>
      Number(level) >= profile.apiRange.min &&
      (profile.apiRange.max === undefined || Number(level) <= profile.apiRange.max),
  );
}

/** why: the level a lease runs on, or the refusal that tells the user which image to install, never an empty version. */
function levelFor(
  profile: (typeof REDROID_PROFILES)[number],
  request: ExactDeviceRequest,
  installed: readonly string[],
): string {
  const fitting = levelsInRange(profile, installed);
  const level = request.osVersion ?? fitting.at(-1);
  if (level === undefined) {
    throw noRedroidImage(
      request.model,
      levelsInRange(profile, Object.keys(REDROID_IMAGE_TAGS)).at(-1),
    );
  }
  // why: the range comes before the installed check: no download makes a model fit a level outside its range, so a missing image there is refused with no command to install it.
  if (levelsInRange(profile, [level]).length === 0) {
    throw redroidImageOutOfRange(
      request.model,
      level,
      apiRangeMisfit(profile, level) ?? "it is outside its API range",
    );
  }
  if (!installed.includes(level)) throw missingRedroidImage(level);
  return level;
}

function profileOf(model: string): (typeof REDROID_PROFILES)[number] | undefined {
  const lowered = model.toLowerCase();
  return REDROID_PROFILES.find((candidate) =>
    candidate.names.some((name) => name.toLowerCase() === lowered),
  );
}

function screenOf(model: string): { width: string; height: string; dpi: string } {
  const hardware = profileOf(model)?.hardware ?? {};
  return {
    dpi: hardware["hw.lcd.density"] ?? "",
    height: hardware["hw.lcd.height"] ?? "",
    width: hardware["hw.lcd.width"] ?? "",
  };
}

/** why: the tunnels' owner outlives one start of the backend: an engine that restarts builds a new backend, and a lease that ends after it must still free the listeners the first one opened. */
export interface RedroidTunnels {
  deviceTcp?: AndroidDeviceTcp;
}

export interface RedroidBackendOptions {
  readonly adb: string;
  readonly adbServerPort: number;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly bootTimeoutMs: number;
  readonly clock: Clock;
  readonly docker: { readonly context?: string; readonly host?: string };
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly processRunner: ProcessRunner;
  readonly tcpProbe: TcpProbe;
  /** why: the screen and the input ride on the scrcpy server, so the backend offers them only when its path, a filesystem to read it from and a connector are given. */
  readonly filesystem?: Filesystem;
  readonly scrcpyServerPath?: string;
  readonly tcpStreamConnector?: TcpStreamConnector;
  /** why: the worker's `android.dnsServers`; Android in a Redroid container takes its DNS only from boot arguments, never from the container's own resolver. */
  readonly dnsServers?: readonly string[];
  /** why: I9: the operator's `android.redroid.cpus` and `memoryMiB`, passed to `docker create` when set. */
  readonly limits?: { readonly cpus?: number | undefined; readonly memoryMiB?: number | undefined };
  /** why: tunnels listen on the worker's loopback, so the backend offers them only with a listener factory. */
  readonly tcpListener?: TcpListenerFactory;
  /** why: the holder every start of this backend shares, so the first start builds the tunnels' owner and a later one takes it. */
  readonly tunnels?: RedroidTunnels;
}

/** why: Redroid's `ipconfigstore` reads `redroid_net_ndns` servers from `redroid_net_dns1..n` and falls back to 8.8.8.8 when the count is 0. */
function dnsBootArgs(servers: readonly string[] | undefined): string[] {
  if (servers === undefined) return [];
  return [
    `androidboot.redroid_net_ndns=${servers.length}`,
    ...servers.map((server, index) => `androidboot.redroid_net_dns${index + 1}=${server}`),
  ];
}

/** why: what the Redroid backend builds: the virtual verbs of a `Driver` for the devices it made, which `redroid/module.ts` turns into the parts of a `PlatformBackend`. */
export type RedroidBackend = Pick<
  Driver,
  | "resolveSpec"
  | "provision"
  | "makeReady"
  | "shutdown"
  | "destroy"
  | "listManaged"
  | "listCatalog"
  | "estimate"
  | "leaseEnvironment"
  | "passthrough"
  | "screenCapture"
  | "input"
  | "deviceTcp"
> & {
  /** why: the 30 s check of a running backend: throws `BackendRejectedError` when its engine no longer answers. */
  readonly check: () => Promise<void>;
  /** why: I12: the images this backend installs as components. */
  readonly components: Pick<
    Driver,
    "findComponent" | "installComponent" | "listComponents" | "removeComponent"
  >;
};

/** why: I10: the answer to `baseline save` for a Redroid device, which the platform driver gives even while the engine is down. */
export const REDROID_SAVE_REFUSAL =
  "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one";

function unbuilt(verb: string): never {
  throw new Error(`The Redroid backend does not answer ${verb} yet`);
}

export async function startRedroidBackend(options: RedroidBackendOptions): Promise<RedroidBackend> {
  await verifyEngine(dockerOf(options));
  return createRedroidBackend(options);
}

function dockerOf(options: RedroidBackendOptions): Docker {
  return new Docker({
    baseEnv: options.baseEnv,
    context: options.docker.context,
    host: options.docker.host,
    processRunner: options.processRunner,
  });
}

export function createRedroidBackend(options: RedroidBackendOptions): RedroidBackend {
  const docker = dockerOf(options);
  const adbEnv = (): NodeJS.ProcessEnv => ({
    ...options.baseEnv,
    ANDROID_ADB_SERVER_PORT: String(options.adbServerPort),
  });
  const adb = async (args: readonly string[]) =>
    await options.processRunner.run(options.adb, args, {
      env: adbEnv(),
      timeoutMs: ADB_TIMEOUT_MS,
    });
  const sleep = async (ms: number): Promise<void> =>
    new Promise((resolve) => options.clock.setTimer(ms, resolve));

  let portTurn: Promise<void> = Promise.resolve();
  /** why: I15: a port is free until its container exists, so one provision's pick and create finish before the next provision reads the engine's list. */
  async function inPortTurn<Result>(work: () => Promise<Result>): Promise<Result> {
    const before = portTurn;
    let finish!: () => void;
    portTurn = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await before;
    try {
      return await work();
    } finally {
      finish();
    }
  }

  async function freePort(): Promise<number> {
    const held = new Set((await docker.listAll()).map((row) => row.port));
    for (let port = PORT_FIRST; port <= PORT_LAST; port += 1) {
      if (!held.has(port) && !(await options.tcpProbe.isListening(port, PROBE_TIMEOUT_MS)))
        return port;
    }
    throw new Error(`No free Redroid port in ${PORT_FIRST}-${PORT_LAST}`);
  }

  async function installedLevels(): Promise<readonly string[]> {
    const levels: string[] = [];
    for (const [level, tag] of Object.entries(REDROID_IMAGE_TAGS)) {
      if (await docker.hasImage(`${REDROID_REPOSITORY}:${tag}`)) levels.push(level);
    }
    return levels;
  }

  async function listCatalog(): Promise<DriverCatalogEntry> {
    const runtimes = await installedLevels();
    const profiles = REDROID_PROFILES;
    const fits = (profile: (typeof profiles)[number]): readonly string[] =>
      levelsInRange(profile, runtimes);
    return {
      defaultRuntime: runtimes.at(-1),
      modelAliases: Object.fromEntries(
        profiles.map((profile) => [
          profile.name,
          profile.names.filter((name) => name !== profile.name),
        ]),
      ),
      modelClasses: Object.fromEntries(
        profiles.map((profile) => [profile.name, profile.deviceClass]),
      ),
      modelRuntimes: Object.fromEntries(profiles.map((profile) => [profile.name, fits(profile)])),
      models: profiles.map((profile) => profile.name),
      runtimes,
    };
  }

  async function resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    if (request.imageTag !== undefined) {
      // why: B33: the worker's default tag names an image Redroid never has, so the resolver's attempt falls through to the request's own level.
      if (request.defaultTag === true)
        throw new RuntimeMissingError("android", request.osVersion ?? "");
      throw new UnsupportedRequestOptionError("android", "an image tag on redroid");
    }
    const profile = profileOf(request.model);
    if (profile === undefined) {
      throw new UnknownModelError("android", request.model);
    }
    const level = levelFor(profile, request, await installedLevels());
    return {
      backend: "redroid",
      model: request.model,
      osVersion: level,
      physical: false,
      platform: "android",
    };
  }

  async function provision(spec: VirtualSpec): Promise<VirtualDriverDevice> {
    const deviceId = options.idGenerator.generate();
    const container = `simlock-${options.instanceId.slice(0, 8)}-${deviceId}`;
    const image = `${REDROID_REPOSITORY}:${redroidImageTag(spec.osVersion) ?? ""}`;
    const screen = screenOf(spec.model);
    const { cpus, memoryMiB } = options.limits ?? {};
    const { created, port } = await inPortTurn(async () => {
      const taken = await freePort();
      const result = await docker.run([
        "create",
        // why: safety rule 4: an image removed since the lease was resolved is never pulled by this create, which has no consent to download.
        "--pull",
        "never",
        "--name",
        container,
        "--privileged",
        "--label",
        `simlock.instance=${options.instanceId}`,
        "--label",
        "simlock.backend=redroid",
        "--label",
        `simlock.device=${deviceId}`,
        "--label",
        `simlock.port=${taken}`,
        "-p",
        `127.0.0.1:${taken}:5555`,
        ...(cpus === undefined ? [] : ["--cpus", String(cpus)]),
        ...(memoryMiB === undefined ? [] : ["--memory", `${memoryMiB}m`]),
        image,
        `androidboot.redroid_width=${screen.width}`,
        `androidboot.redroid_height=${screen.height}`,
        `androidboot.redroid_dpi=${screen.dpi}`,
        ...dnsBootArgs(options.dnsServers),
      ]);
      return { created: result, port: taken };
    });
    if (created.code !== 0 && /No such image/i.test(created.stderr)) {
      throw missingRedroidImage(spec.osVersion);
    }
    if (created.code !== 0) {
      throw new Error(`docker create ${container} failed: ${created.stderr.trim().split("\n")[0]}`);
    }
    const inspected = await docker.run(["inspect", "--format", INSPECT_FORMAT, container]);
    const data: RedroidDriverData = {
      container,
      image,
      imageId: inspected.stdout.trim().split(" ")[2] ?? "",
      port,
      serial: `127.0.0.1:${port}`,
    };
    return { address: data.serial, deviceId, driverData: data, physical: false };
  }

  /** why: `docker rm -f` of a container already gone exits 0, so a failure is the engine's own and the device is not gone. */
  async function removeContainer(data: RedroidDriverData): Promise<void> {
    const removed = await docker.run(["rm", "-f", data.container]);
    if (removed.code !== 0 && !removed.stderr.includes("No such container")) {
      throw new Error(`docker rm ${data.container} failed: ${removed.stderr.trim()}`);
    }
  }

  /** why: safety rule 2: only a first boot removes what it created; a recovery or a confirmation that fails leaves the container and its `/data` stopped, as the `avd` backend keeps its AVD. */
  async function failBoot(
    data: RedroidDriverData,
    purpose: Parameters<RedroidBackend["makeReady"]>[1]["purpose"],
    error: BootTimeoutError,
  ): Promise<never> {
    if (purpose === "prepare") await removeContainer(data);
    else await stopContainer(data);
    throw error;
  }

  /** why: B13: what a boot in progress learns from the engine alone: a container that exited, or one `docker inspect` cannot read, ends it with the reason. */
  async function containerFailure(data: RedroidDriverData): Promise<string | undefined> {
    const inspected = await docker.run(["inspect", "--format", INSPECT_FORMAT, data.container]);
    if (inspected.code !== 0) return inspected.stderr.trim() || "docker inspect failed";
    const [status, exitCode] = inspected.stdout.trim().split(" ");
    return status === "exited" ? `container exited with code ${exitCode ?? ""}` : undefined;
  }

  /** why: I8: a refused `adb connect` exits 0 and prints `failed to connect`, so its text decides whether to read the property; X43: the properties pass before the package manager answers, so ready is `pm path android` answering too. */
  async function answersAsBooted(data: RedroidDriverData): Promise<boolean> {
    const connected = await adb(["connect", data.serial]);
    if (connected.stdout.includes("failed to connect")) return false;
    const ready = await adb(["-s", data.serial, "shell", "getprop", "sys.boot_completed"]);
    if (ready.stdout.trim() !== "1") return false;
    const manager = await adb(["-s", data.serial, "shell", "pm", "path", "android"]);
    return manager.code === 0 && manager.stdout.includes("package:");
  }

  async function makeReady(
    device: VirtualDriverDevice,
    boot: Parameters<RedroidBackend["makeReady"]>[1],
  ): Promise<VirtualDriverDevice> {
    const data = dataOf(device);
    // why: B15: a recovery boots a container that stopped answering again from its stored port, so a running one is stopped first.
    if (boot.purpose === "recover") await stopContainer(data);
    const started = await docker.run(["start", data.container]);
    // why: a container that is gone is no boot that ran out of time: it is the driver's crash, as an emulator whose folder is gone.
    if (started.code !== 0 && started.stderr.includes("No such container")) {
      throw new DriverCrashError(`docker start ${data.container} failed: it is gone`);
    }
    if (started.code !== 0) {
      return await failBoot(
        data,
        boot.purpose,
        new BootTimeoutError(device.deviceId, started.stderr.trim()),
      );
    }
    const deadline = options.clock.now() + options.bootTimeoutMs;
    for (;;) {
      const broken = await containerFailure(data);
      if (broken !== undefined) {
        return await failBoot(data, boot.purpose, new BootTimeoutError(device.deviceId, broken));
      }
      if (await answersAsBooted(data)) break;
      if (options.clock.now() >= deadline) {
        return await failBoot(data, boot.purpose, new BootTimeoutError(device.deviceId));
      }
      await sleep(BOOT_POLL_MS);
    }
    return { ...device, address: data.serial };
  }

  async function stopContainer(data: RedroidDriverData): Promise<void> {
    await adb(["disconnect", data.serial]);
    const stopped = await docker.run(["stop", "-t", "2", data.container]);
    if (stopped.code !== 0 && !stopped.stderr.includes("No such container")) {
      throw new Error(`docker stop ${data.container} failed: ${stopped.stderr.trim()}`);
    }
  }

  async function destroy(device: VirtualDriverDevice): Promise<void> {
    const data = dataOf(device);
    await stopContainer(data);
    await removeContainer(data);
    // why: a container that is gone holds no tunnel port, so the listeners its device opened are freed with it.
    await deviceTcp?.release(device);
  }

  async function listManaged(): Promise<DriverReality> {
    const rows = await docker.run([
      "ps",
      "-a",
      "--filter",
      `label=simlock.instance=${options.instanceId}`,
      "--filter",
      "label=simlock.backend=redroid",
      "--format",
      CONTAINER_LIST_FORMAT,
    ]);
    if (rows.code !== 0) {
      throw new BackendRejectedError("engine-unreachable", rows.stderr.trim().split("\n")[0] ?? "");
    }
    const devices: ObservedDevice[] = [];
    const containers = parseContainerRows(rows.stdout);
    const states = containers.some((row) => row.state === "running")
      ? await adbStates()
      : new Map<string, string>();
    for (const row of containers) {
      const serial = `127.0.0.1:${row.port}`;
      const runState: ObservedDevice["runState"] =
        row.state === "running" ? await serialRunState(serial, states.get(serial)) : "stopped";
      devices.push({
        // why: Reconnaissance only: an observed device is never granted, and the registry's own row holds the image.
        address: "",
        deviceId: row.deviceId,
        driverData: { container: row.name, image: "", imageId: "", port: row.port, serial },
        runState,
      });
    }
    return { devices, processes: [] };
  }

  /** why: B31: the state simlock's adb server holds for each serial it knows, read once for a listing. */
  async function adbStates(): Promise<ReadonlyMap<string, string>> {
    const listed = await adb(["devices"]);
    return new Map(
      listed.stdout.split("\n").flatMap((line) => {
        const [serial, state] = line.trim().split(/\s+/);
        return serial !== undefined && state !== undefined && serial.includes(":")
          ? [[serial, state] as const]
          : [];
      }),
    );
  }

  /** why: B31: a running container is running only when its serial is a `device`; one that dropped off is connected again, and `offline` is a boot or a recovery on its way. */
  async function serialRunState(
    serial: string,
    state: string | undefined,
  ): Promise<ObservedDevice["runState"]> {
    if (state === "device") return "running";
    if (state === "offline") return "transitioning";
    const connected = await adb(["connect", serial]);
    // why: B31: only adb's own `connected to` says the serial answers; a failed call or an empty answer is not a running device.
    return connected.code === 0 &&
      connected.stdout.includes("connected to") &&
      !connected.stdout.includes("failed")
      ? "running"
      : "stopped";
  }

  const rules = new PassthroughRules({
    adb: options.adb,
    adbServerPort: options.adbServerPort,
    // why: only the virtual path of the rules runs here, and it reads neither the tools nor a phone.
    adbTools: undefined as never,
    physical: {
      passthrough: async () => unbuilt("a phone's passthrough"),
      runAdb: async () => unbuilt("a phone's adb"),
    },
    platform: "android",
    processRunner: options.processRunner,
    refusesEmu: true,
  });

  const targetFor = async (device: VirtualDriverDevice | PhysicalDriverDevice) =>
    emulatorScreenTarget(
      options.processRunner,
      options.adb,
      options.tcpStreamConnector as TcpStreamConnector,
      options.adbServerPort,
      adbEnv,
      dataOf(device).serial,
      device as VirtualDriverDevice,
    );
  const { filesystem, scrcpyServerPath, tcpStreamConnector } = options;
  const channelsOffered =
    filesystem !== undefined && scrcpyServerPath !== undefined && tcpStreamConnector !== undefined;
  const screenCapture: ScreenCapture | undefined = channelsOffered
    ? createAndroidScreenCapture({
        clock: options.clock,
        filesystem,
        serverPath: scrcpyServerPath,
        targetFor,
      })
    : undefined;
  const input: DeviceInputFactory | undefined = channelsOffered
    ? createAndroidDeviceInput({ clock: options.clock, serverPath: scrcpyServerPath, targetFor })
    : undefined;

  const buildDeviceTcp = (): AndroidDeviceTcp | undefined =>
    options.tcpListener === undefined
      ? undefined
      : {
          ...createAndroidDeviceTcp({
            clock: options.clock,
            connector: tcpStreamConnector,
            listeners: options.tcpListener,
            target: tcpStreamConnector === undefined ? undefined : targetFor,
            // why: a Redroid device is its own container, so the registry's record is the proof it is simlock's.
            isOwn: async () => true,
            runAdb: async (device, args, timeoutMs) =>
              await options.processRunner.run(options.adb, ["-s", dataOf(device).serial, ...args], {
                env: adbEnv(),
                timeoutMs,
              }),
            warn: () => undefined,
          }),
          // why: only an emulator program serves adb on a console port; a container's adb is its serial.
          supportsEmulatorPort: () => false,
        };
  const deviceTcp = options.tunnels?.deviceTcp ?? buildDeviceTcp();
  if (options.tunnels !== undefined && deviceTcp !== undefined)
    options.tunnels.deviceTcp = deviceTcp;

  return {
    check: async () => verifyEngine(docker),
    components: createRedroidComponents({
      clock: options.clock,
      docker,
      processRunner: options.processRunner,
    }),
    deviceTcp,
    input,
    screenCapture,
    destroy,
    estimate: (estimate) => {
      switch (estimate.operation) {
        case "provision":
          return PROVISION_ESTIMATE_MS;
        case "boot":
          return BOOT_ESTIMATE_MS;
        case "reclaim":
          return RECLAIM_ESTIMATE_MS;
      }
    },
    leaseEnvironment: () => ({ ANDROID_ADB_SERVER_PORT: String(options.adbServerPort) }),
    listCatalog,
    listManaged,
    makeReady,
    passthrough: async (_tool, device, args, context) =>
      await rules.passthrough(device, args, context),
    provision,
    resolveSpec,
    shutdown: async (device) => stopContainer(dataOf(device)),
  };
}
