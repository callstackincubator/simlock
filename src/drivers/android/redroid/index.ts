import {
  BackendRejectedError,
  BootTimeoutError,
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
import { ProcessSpawnError, type ProcessRunner } from "../../../ports/process/index.js";
import type { Filesystem } from "../../../ports/filesystem/index.js";
import type { TcpListenerFactory, TcpProbe, TcpStreamConnector } from "../../../ports/tcp/index.js";
import type { AndroidBackend } from "../backend.js";
import type { RedroidDriverData } from "./device-data.js";
import { CONTAINER_LIST_FORMAT, Docker, parseContainerRows } from "./docker.js";
import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY } from "./images.js";

export { REDROID_IMAGE_TAGS, REDROID_REPOSITORY };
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
  /** why: I9: the operator's `android.redroid.cpus` and `memoryMiB`, passed to `docker create` when set. */
  readonly limits?: { readonly cpus?: number | undefined; readonly memoryMiB?: number | undefined };
  /** why: tunnels listen on the worker's loopback, so the backend offers them only with a listener factory. */
  readonly tcpListener?: TcpListenerFactory;
}

function unbuilt(verb: string): never {
  throw new Error(`The Redroid backend does not answer ${verb} yet`);
}

/** why: ADR 0102 §4: the backend runs only while the engine answers as Linux; each way it does not is a reason the operator can act on. */
async function verifyEngine(docker: Docker): Promise<void> {
  let info;
  try {
    info = await docker.run(["info", "--format", "{{.OSType}} {{.Architecture}}"]);
  } catch (error: unknown) {
    if (error instanceof ProcessSpawnError) {
      throw new BackendRejectedError("docker-missing", "docker was not found on the PATH");
    }
    throw error;
  }
  const firstLine = info.stderr.trim().split("\n")[0] ?? "";
  if (info.code !== 0) {
    throw new BackendRejectedError(
      firstLine.includes("context not found") ? "context-missing" : "engine-unreachable",
      firstLine,
    );
  }
  const osType = info.stdout.trim().split(" ")[0] ?? "";
  if (osType !== "linux") {
    throw new BackendRejectedError(
      "engine-not-linux",
      `the Docker engine runs ${osType}, not Linux`,
    );
  }
}

export async function startRedroidBackend(options: RedroidBackendOptions): Promise<AndroidBackend> {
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

export function createRedroidBackend(options: RedroidBackendOptions): AndroidBackend {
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
      runtimes.filter(
        (level) =>
          Number(level) >= profile.apiRange.min &&
          (profile.apiRange.max === undefined || Number(level) <= profile.apiRange.max),
      );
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
    if (profileOf(request.model) === undefined) {
      throw new UnknownModelError("android", request.model);
    }
    const levels = await installedLevels();
    const level = request.osVersion ?? levels.at(-1);
    if (level === undefined || !levels.includes(level)) {
      throw new RuntimeMissingError("android", level ?? "");
    }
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
    const port = await freePort();
    const container = `simlock-${options.instanceId.slice(0, 8)}-${deviceId}`;
    const image = `${REDROID_REPOSITORY}:${REDROID_IMAGE_TAGS[spec.osVersion] ?? ""}`;
    const screen = screenOf(spec.model);
    const { cpus, memoryMiB } = options.limits ?? {};
    const created = await docker.run([
      "create",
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
      `simlock.port=${port}`,
      "-p",
      `127.0.0.1:${port}:5555`,
      ...(cpus === undefined ? [] : ["--cpus", String(cpus)]),
      ...(memoryMiB === undefined ? [] : ["--memory", `${memoryMiB}m`]),
      image,
      `androidboot.redroid_width=${screen.width}`,
      `androidboot.redroid_height=${screen.height}`,
      `androidboot.redroid_dpi=${screen.dpi}`,
    ]);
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

  async function failBoot(data: RedroidDriverData, error: BootTimeoutError): Promise<never> {
    await docker.run(["rm", "-f", data.container]);
    throw error;
  }

  async function makeReady(
    device: VirtualDriverDevice,
    boot: Parameters<AndroidBackend["makeReady"]>[1],
  ): Promise<VirtualDriverDevice> {
    const data = dataOf(device);
    // why: B15: a recovery boots a container that stopped answering again from its stored port, so a running one is stopped first.
    if (boot.purpose === "recover") await stopContainer(data);
    const started = await docker.run(["start", data.container]);
    if (started.code !== 0) {
      return await failBoot(data, new BootTimeoutError(device.deviceId, started.stderr.trim()));
    }
    const deadline = options.clock.now() + options.bootTimeoutMs;
    for (;;) {
      const [status, exitCode] = (
        await docker.run(["inspect", "--format", INSPECT_FORMAT, data.container])
      ).stdout
        .trim()
        .split(" ");
      if (status === "exited") {
        return await failBoot(
          data,
          new BootTimeoutError(device.deviceId, `container exited with code ${exitCode ?? ""}`),
        );
      }
      // why: I8: a refused `adb connect` exits 0 and prints `failed to connect`, so the text decides whether to read the property.
      const connected = await adb(["connect", data.serial]);
      if (!connected.stdout.includes("failed to connect")) {
        const ready = await adb(["-s", data.serial, "shell", "getprop", "sys.boot_completed"]);
        if (ready.stdout.trim() === "1") break;
      }
      if (options.clock.now() >= deadline) {
        return await failBoot(data, new BootTimeoutError(device.deviceId));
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
    await docker.run(["rm", "-f", data.container]);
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
    return connected.stdout.includes("failed") ? "stopped" : "running";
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

  const deviceTcp: AndroidDeviceTcp | undefined =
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

  return {
    check: async () => verifyEngine(docker),
    deviceTcp,
    input,
    screenCapture,
    destroy,
    destroySource: async () => unbuilt("destroySource"),
    estimate: () => 0,
    leaseEnvironment: () => ({ ANDROID_ADB_SERVER_PORT: String(options.adbServerPort) }),
    listCatalog,
    listManaged,
    listSources: async () => [],
    makeReady,
    passthrough: async (_tool, device, args, context) =>
      await rules.passthrough(device, args, context),
    provision,
    resolveSpec,
    saveRefusal: () =>
      "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one",
    saveSource: async () => unbuilt("saveSource"),
    shutdown: async (device) => stopContainer(dataOf(device)),
  };
}
