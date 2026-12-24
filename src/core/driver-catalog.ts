import { type Logger, NoopLogger } from "../ports/logging/index.js";
import type { TcpStream } from "../ports/tcp/index.js";
import { classCandidates, pairedRuntimes, untaggedRuntimes } from "../contract/catalog/index.js";
import {
  DEVICE_CLASSES,
  type DeviceClass,
  type VirtualSpec,
  type Platform,
  type ExactDeviceRequest,
  type Driver,
  type DriverCatalogEntry,
  type PassthroughCommand,
  type PassthroughContext,
  type PhysicalDriverDevice,
  type VirtualDriverDevice,
} from "../driver-api/index.js";
import {
  AppFilesError,
  type AppFilesRead,
  type AppFilesWrite,
} from "../driver-api/io/app-files/index.js";
import {
  DeviceTcpError,
  unsupportedEmulatorPortMessage,
  unsupportedTunnelMessage,
  type DeviceReverse,
} from "../driver-api/io/tcp/index.js";
import { type DeviceInput, type UnavailableDeviceInput } from "../driver-api/io/input/index.js";
import {
  type ScreenFeed,
  ScreenNotSupportedError,
  type ScreenSettings,
} from "../driver-api/io/screen/index.js";
import { stableError } from "../shared/stable-error/index.js";
import { NoDriverError, UnknownPassthroughToolError } from "./errors/index.js";

export type ModelPreferences = Readonly<
  Partial<Record<Platform, Readonly<Partial<Record<DeviceClass, readonly string[]>>>>>
>;

export interface PlatformCatalog extends DriverCatalogEntry {
  readonly platform: Platform;
  readonly classDefaults: Readonly<Partial<Record<DeviceClass, string>>>;
  /** why: `false` for a platform whose `<platform>.virtualDevices` is off (ADR 0084 §3); absent otherwise. */
  readonly virtualDevices?: false;
}

export interface ScreenAvailability {
  readonly platform: Platform;
  readonly reason?: string;
}

/** why: the catalog entry of a platform whose virtual devices are off: the platform stays so a gateway still routes phone requests to this worker (ADR 0084 §3). */
function phonesOnlyEntry(platform: Platform): PlatformCatalog {
  return {
    classDefaults: {},
    defaultRuntime: undefined,
    modelAliases: {},
    modelClasses: {},
    modelRuntimes: {},
    models: [],
    platform,
    runtimes: [],
    virtualDevices: false,
  };
}

export class DriverCatalog {
  readonly #drivers: ReadonlyMap<Platform, Driver>;
  readonly #logger: Logger;
  readonly #preferences: ModelPreferences;
  readonly #virtualDevices: Readonly<Partial<Record<Platform, boolean>>>;

  constructor(
    drivers: readonly Driver[],
    options: {
      readonly logger?: Logger | undefined;
      readonly preferences?: ModelPreferences | undefined;
      /** why: a platform set to `false` serves enrolled physical devices only (ADR 0084 §1). */
      readonly virtualDevices?: Readonly<Partial<Record<Platform, boolean>>> | undefined;
    } = {},
  ) {
    this.#virtualDevices = options.virtualDevices ?? {};
    this.#drivers = new Map(drivers.map((driver) => [driver.platform, driver]));
    this.#preferences = options.preferences ?? {};
    this.#logger = options.logger?.child("driver-catalog") ?? new NoopLogger();
  }

  /** why: false only for a platform whose `<platform>.virtualDevices` key is false (ADR 0084 §1). */
  virtualDevices(platform: Platform): boolean {
    return this.#virtualDevices[platform] !== false;
  }

  get(platform: Platform): Driver {
    const driver = this.#drivers.get(platform);
    if (driver === undefined) throw new NoDriverError(platform);
    return driver;
  }

  async passthrough(
    tool: string,
    device: VirtualDriverDevice | PhysicalDriverDevice | undefined,
    args: readonly string[],
    context?: PassthroughContext,
  ): Promise<PassthroughCommand> {
    for (const driver of this.#drivers.values()) {
      if (driver.passthroughTools?.includes(tool) === true && driver.passthrough !== undefined) {
        return await driver.passthrough(tool, device, args, context);
      }
    }
    throw new UnknownPassthroughToolError(tool);
  }

  async openScreen(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    settings: ScreenSettings,
    signal: AbortSignal,
  ): Promise<ScreenFeed> {
    const capture = this.#drivers.get(platform)?.screenCapture;
    if (capture === undefined) {
      throw new ScreenNotSupportedError(`A ${platform} device's screen cannot be streamed`);
    }
    return await capture.open(device, settings, signal);
  }

  async openInput(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    signal: AbortSignal,
  ): Promise<DeviceInput | UnavailableDeviceInput> {
    const factory = this.#drivers.get(platform)?.input;
    if (factory === undefined) return { unavailable: `${platform} devices take no input` };
    return await factory.open(device, signal);
  }

  supportsAppFiles(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): boolean {
    return this.#drivers.get(platform)?.appFiles?.supports(device) ?? false;
  }

  async writeAppFiles(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesWrite,
    signal: AbortSignal,
  ): Promise<void> {
    const appFiles = this.#drivers.get(platform)?.appFiles;
    if (appFiles === undefined) {
      throw new AppFilesError(
        "APP_FILES_FAILED",
        `the ${platform} driver copies nothing into apps`,
      );
    }
    await appFiles.write(device, request, signal);
  }

  async readAppFiles(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    request: AppFilesRead,
    signal: AbortSignal,
  ): Promise<void> {
    const appFiles = this.#drivers.get(platform)?.appFiles;
    if (appFiles === undefined) {
      throw new AppFilesError(
        "APP_FILES_FAILED",
        `the ${platform} driver copies nothing out of apps`,
      );
    }
    await appFiles.read(device, request, signal);
  }

  supportsDeviceTcp(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): boolean {
    return this.#drivers.get(platform)?.deviceTcp?.supports(device) ?? false;
  }

  async reverseDevicePort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    devicePort: number,
    signal: AbortSignal,
  ): Promise<DeviceReverse> {
    const deviceTcp = this.#drivers.get(platform)?.deviceTcp;
    if (deviceTcp === undefined) {
      throw new DeviceTcpError(
        "TUNNEL_UNSUPPORTED",
        unsupportedTunnelMessage(platform, device.physical),
      );
    }
    return await deviceTcp.reverse(device, devicePort, signal);
  }

  async connectDevicePort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    devicePort: number,
    signal: AbortSignal,
  ): Promise<TcpStream> {
    const deviceTcp = this.#drivers.get(platform)?.deviceTcp;
    if (deviceTcp === undefined) {
      throw new DeviceTcpError(
        "TUNNEL_UNSUPPORTED",
        unsupportedTunnelMessage(platform, device.physical),
      );
    }
    return await deviceTcp.connect(device, devicePort, signal);
  }

  /** why: I14: the noun the device's backend declares for it, or none. */
  deviceNoun(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): string | undefined {
    return this.#drivers.get(platform)?.deviceNoun?.(device);
  }

  supportsEmulatorPort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): boolean {
    return this.#drivers.get(platform)?.deviceTcp?.supportsEmulatorPort?.(device) ?? false;
  }

  async connectEmulatorPort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    name: string,
    signal: AbortSignal,
  ): Promise<TcpStream> {
    const deviceTcp = this.#drivers.get(platform)?.deviceTcp;
    if (deviceTcp?.connectEmulatorPort === undefined) {
      throw new DeviceTcpError(
        "TUNNEL_UNSUPPORTED",
        unsupportedEmulatorPortMessage(
          name,
          platform,
          device.physical,
          this.deviceNoun(platform, device),
        ),
      );
    }
    return await deviceTcp.connectEmulatorPort(device, name, signal);
  }

  async screenAvailability(): Promise<readonly ScreenAvailability[]> {
    return await Promise.all(
      [...this.#drivers.values()].flatMap((driver) =>
        driver.screenCapture === undefined
          ? []
          : [
              driver.screenCapture
                .unavailable()
                .then((reason) =>
                  reason === undefined
                    ? { platform: driver.platform }
                    : { platform: driver.platform, reason },
                ),
            ],
      ),
    );
  }

  async resolveSpec(request: ExactDeviceRequest): Promise<VirtualSpec> {
    return this.get(request.platform).resolveSpec(request);
  }

  /** why: the running backends of a platform's driver, in order; none for a platform with no driver or one way to make devices. */
  backends(platform: Platform): readonly string[] {
    return this.#drivers.get(platform)?.backends?.() ?? [];
  }

  /** why: ADR 0131 §4: the backend the platform declares as its default, which answers where nothing names one; none for a platform whose driver has no backends. */
  defaultBackend(platform: Platform): string | undefined {
    return this.#drivers.get(platform)?.defaultBackend;
  }

  /** why: whether the platform's driver chooses among backends at all; one that does and runs none cannot make a virtual device (`NO_DRIVER`). */
  hasBackends(platform: Platform): boolean {
    return this.#drivers.get(platform)?.backends !== undefined;
  }

  /** why: ADR 0102 §5: whether a lease request may name an image tag on a running backend of the platform. */
  backendTakesImageTags(platform: Platform, backend: string): boolean {
    return this.#drivers.get(platform)?.backendTakesImageTags?.(backend) ?? true;
  }

  /** why: the backends of a platform's driver that are loaded for cleanup only, whose idle devices startup deletes. */
  drainedBackends(platform: Platform): readonly string[] {
    return this.#drivers.get(platform)?.drainedBackends?.() ?? [];
  }

  async listCatalog(
    platform?: Platform,
    options?: { readonly fresh?: boolean; readonly backend?: string },
  ): Promise<readonly PlatformCatalog[]> {
    const listed = await Promise.all(
      this.select(platform).map(async (driver): Promise<PlatformCatalog | undefined> => {
        if (!this.virtualDevices(driver.platform)) return phonesOnlyEntry(driver.platform);
        try {
          const entry = await driver.listCatalog(options);
          return {
            platform: driver.platform,
            ...entry,
            classDefaults: this.#classDefaults(driver.platform, entry),
          };
        } catch (error: unknown) {
          if (platform !== undefined) throw error;
          this.#logger.warn("A driver could not read its catalog", {
            error: stableError(error),
            platform: driver.platform,
          });
          return undefined;
        }
      }),
    );
    return listed.filter((entry) => entry !== undefined);
  }

  #classDefaults(
    platform: Platform,
    entry: DriverCatalogEntry,
  ): Partial<Record<DeviceClass, string>> {
    const defaults: Partial<Record<DeviceClass, string>> = {};
    for (const deviceClass of DEVICE_CLASSES) {
      const counted = classCandidates(
        entry,
        deviceClass,
        this.#preferences[platform]?.[deviceClass] ?? [],
      );
      const chosen =
        counted.find((model) => untaggedRuntimes(entry, model).length > 0) ??
        counted.find((model) => pairedRuntimes(entry, model).length > 0) ??
        counted[0];
      if (chosen !== undefined) defaults[deviceClass] = chosen;
    }
    return defaults;
  }

  select(platform?: Platform): readonly Driver[] {
    if (platform === undefined) return [...this.#drivers.values()];
    const driver = this.#drivers.get(platform);
    return driver === undefined ? [] : [driver];
  }
}
