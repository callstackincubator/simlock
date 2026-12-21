import type {
  Platform,
  PhysicalDriverDevice,
  VirtualDriverDevice,
} from "../../driver-api/index.js";
import { AppFilesError, type AppFiles } from "../../driver-api/io/app-files/index.js";
import type { DeviceInputFactory } from "../../driver-api/io/input/index.js";
import { ScreenNotSupportedError, type ScreenCapture } from "../../driver-api/io/screen/index.js";
import {
  DeviceTcpError,
  type DeviceTcp,
  type SweptDevice,
  unsupportedTunnelMessage,
} from "../../driver-api/io/tcp/index.js";

type AnyDevice = VirtualDriverDevice | PhysicalDriverDevice;

/** why: the live channels one device's owner (a backend, or the phone part) offers; each is optional as on `Driver`. */
export interface ChannelOwner {
  readonly screenCapture?: ScreenCapture | undefined;
  readonly input?: DeviceInputFactory | undefined;
  readonly deviceTcp?: DeviceTcp | undefined;
  readonly appFiles?: AppFiles | undefined;
}

/** why: the owner of a device's channels, or a throw of `BackendNotRunningError` when its backend does not run. */
export type RouteChannels = (device: AnyDevice) => ChannelOwner;

/** why: the platform's capture asks its readiness of the first loaded owner that has one (the running backends in the order they started, then the drained ones) and opens a device's picture through its own owner. */
export function routedScreenCapture(route: RouteChannels, readiness: ScreenCapture): ScreenCapture {
  return {
    open: async (device, settings, signal) => {
      const capture = route(device).screenCapture;
      if (capture === undefined) {
        throw new ScreenNotSupportedError("this device's backend takes no screen capture");
      }
      return await capture.open(device, settings, signal);
    },
    unavailable: () => readiness.unavailable(),
  };
}

export function routedInput(route: RouteChannels): DeviceInputFactory {
  return {
    open: async (device, signal) => {
      const input = route(device).input;
      if (input === undefined) return { unavailable: "this device's backend takes no input" };
      return await input.open(device, signal);
    },
  };
}

/** why: a tunnel is set on the owner of its device; the sweep gives each owner's `deviceTcp` the devices that owner made, once. */
export function routedDeviceTcp(
  platform: Platform,
  route: RouteChannels,
  owners: readonly ChannelOwner[],
  routable: (device: AnyDevice) => ChannelOwner | undefined,
): DeviceTcp {
  const tcpOf = (device: AnyDevice): DeviceTcp => {
    const tcp = route(device).deviceTcp;
    if (tcp === undefined) {
      throw new DeviceTcpError(
        "TUNNEL_UNSUPPORTED",
        unsupportedTunnelMessage(platform, device.physical),
      );
    }
    return tcp;
  };
  return {
    connect: async (device, devicePort, signal) =>
      await tcpOf(device).connect(device, devicePort, signal),
    connectEmulatorPort: async (device, name, signal) => {
      const tcp = tcpOf(device);
      if (tcp.connectEmulatorPort === undefined) {
        throw new DeviceTcpError(
          "TUNNEL_UNSUPPORTED",
          "this device's backend opens no emulator port",
        );
      }
      return await tcp.connectEmulatorPort(device, name, signal);
    },
    reverse: async (device, devicePort, signal) =>
      await tcpOf(device).reverse(device, devicePort, signal),
    supports: (device) => routable(device)?.deviceTcp?.supports(device) ?? false,
    supportsEmulatorPort: (device) =>
      routable(device)?.deviceTcp?.supportsEmulatorPort?.(device) ?? false,
    sweep: async (devices: readonly SweptDevice[]) => {
      const groups = new Map<DeviceTcp, SweptDevice[]>();
      for (const owner of owners) {
        if (owner.deviceTcp !== undefined && !groups.has(owner.deviceTcp)) {
          groups.set(owner.deviceTcp, []);
        }
      }
      for (const swept of devices) {
        const tcp = routable(swept.device)?.deviceTcp;
        if (tcp !== undefined) groups.get(tcp)?.push(swept);
      }
      await Promise.all([...groups].map(async ([tcp, own]) => tcp.sweep(own)));
    },
  };
}

/** why: a copy into or out of an app is the device's own owner's; an owner with no `appFiles` supports none, so the lease's push or pull is refused as unsupported. */
export function routedAppFiles(route: (device: AnyDevice) => ChannelOwner | undefined): AppFiles {
  const filesOf = (device: AnyDevice): AppFiles => {
    const files = route(device)?.appFiles;
    if (files === undefined) {
      throw new AppFilesError("BAD_REQUEST", "this device's backend takes no app files");
    }
    return files;
  };
  return {
    read: async (device, request, signal) => await filesOf(device).read(device, request, signal),
    supports: (device) => route(device)?.appFiles?.supports(device) ?? false,
    write: async (device, request, signal) => await filesOf(device).write(device, request, signal),
  };
}
