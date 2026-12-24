import type { PhysicalDriverDevice, VirtualDriverDevice } from "../../driver-api/index.js";
import type { AppFiles } from "../../driver-api/io/app-files/index.js";
import type { DeviceInputFactory } from "../../driver-api/io/input/index.js";
import type { ScreenCapture } from "../../driver-api/io/screen/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessResult } from "../../ports/process/index.js";
import type { TcpListenerFactory, TcpStreamConnector } from "../../ports/tcp/index.js";
import { createAndroidAppFiles } from "./app-files.js";
import { createAndroidDeviceTcp, type AndroidDeviceTcp } from "./device-tcp.js";
import { createAndroidDeviceInput } from "./input/index.js";
import { createAndroidScreenCapture, type ScreenTarget } from "./screen/index.js";

type AndroidDevice = VirtualDriverDevice | PhysicalDriverDevice;

/** why: how one backend reaches the devices it made: the adb server they are on and what is checked before a command, which the channels never name themselves. */
export interface AndroidDeviceReach {
  readonly serves: (device: AndroidDevice) => boolean;
  /** why: a sweep acts on an emulator only once its backend proved it Simlock's own; a phone is never swept. */
  readonly isOwn: (device: VirtualDriverDevice) => Promise<boolean>;
  readonly runAdb: (
    device: AndroidDevice,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<ProcessResult>;
  readonly screenTarget: (device: AndroidDevice, tcp: TcpStreamConnector) => Promise<ScreenTarget>;
}

/** why: the live channels of the platform's devices. One object serves every backend that joins it, because the tunnels of one worker share one range of loopback ports: a second holder would hand out a port that a phone's rule still points to. */
export interface AndroidChannels {
  /** why: called by a backend's `open`, so its devices are reachable before any backend starts. */
  readonly join: (reach: AndroidDeviceReach) => void;
  readonly appFiles: AppFiles;
  readonly deviceTcp: AndroidDeviceTcp | undefined;
  readonly input: DeviceInputFactory | undefined;
  readonly screenCapture: ScreenCapture | undefined;
}

export interface AndroidChannelsOptions {
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly logger?: Logger | undefined;
  readonly scrcpyServerPath?: string | undefined;
  readonly tcpListener?: TcpListenerFactory | undefined;
  readonly tcpStreamConnector?: TcpStreamConnector | undefined;
}

export function createAndroidChannels(options: AndroidChannelsOptions): AndroidChannels {
  const joined: AndroidDeviceReach[] = [];
  const reachOf = (device: AndroidDevice): AndroidDeviceReach => {
    const reach = joined.find((candidate) => candidate.serves(device));
    if (reach === undefined) {
      throw new Error(`No Android backend of this worker serves ${device.deviceId}`);
    }
    return reach;
  };
  const runAdb: AndroidDeviceReach["runAdb"] = async (device, args, timeoutMs, signal) =>
    await reachOf(device).runAdb(device, args, timeoutMs, signal);
  const warn = (message: string, detail: Record<string, unknown>): void => {
    options.logger?.warn(message, detail);
  };
  const { scrcpyServerPath, tcpStreamConnector } = options;
  const target =
    tcpStreamConnector === undefined
      ? undefined
      : async (device: AndroidDevice) =>
          await reachOf(device).screenTarget(device, tcpStreamConnector);
  // why: the screen and the input helper ride on the scrcpy server, so without its path they are not offered even when a device port can be opened; the input uses the same jar and targets as the stream, so it is offered exactly when the stream is.
  const scrcpy =
    scrcpyServerPath === undefined || target === undefined
      ? undefined
      : { clock: options.clock, serverPath: scrcpyServerPath, targetFor: target };
  return {
    appFiles: createAndroidAppFiles({ filesystem: options.filesystem, runAdb, warn }),
    deviceTcp:
      options.tcpListener === undefined
        ? undefined
        : createAndroidDeviceTcp({
            clock: options.clock,
            connector: tcpStreamConnector,
            isOwn: async (device) => await reachOf(device).isOwn(device),
            listeners: options.tcpListener,
            runAdb,
            target,
            warn,
          }),
    input:
      scrcpy === undefined
        ? undefined
        : createAndroidDeviceInput({
            ...scrcpy,
            ...(options.logger === undefined ? {} : { logger: options.logger }),
          }),
    join: (reach) => {
      joined.push(reach);
    },
    screenCapture:
      scrcpy === undefined
        ? undefined
        : createAndroidScreenCapture({ ...scrcpy, filesystem: options.filesystem }),
  };
}
