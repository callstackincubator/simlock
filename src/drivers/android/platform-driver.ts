import {
  AVD_BACKEND,
  BackendNotRunningError,
  type DeviceSpec,
  type Driver,
  type DriverDevice,
  type DriverEstimate,
  type DriverReality,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { mergeBackendCatalogs, PHONES_ONLY_CATALOG } from "./catalog-merge.js";
import type { AndroidBackend, AndroidPlatformDriverOptions } from "./backend.js";

/**
 * why: the Android platform driver (ADR 0102 §1) answers every verb as its phone part does, except the virtual verbs of a device, which go to the backend its record's spec names. A proxy keeps the phone part's own private state reachable and leaves each verb it does not route untouched.
 */
export function createAndroidPlatformDriver(options: AndroidPlatformDriverOptions): Driver {
  const { phones } = options;
  const running = new Map(options.backends.map((entry) => [entry.id, entry.backend]));

  function backendOf(id: string | undefined): AndroidBackend {
    const backend = running.get(id ?? AVD_BACKEND);
    if (backend === undefined) throw new BackendNotRunningError("android", id ?? AVD_BACKEND);
    return backend;
  }

  function ownerOf(device: DriverDevice): AndroidBackend {
    return backendOf(device.backend);
  }

  const routed = {
    destroy: async (device: VirtualDriverDevice) => ownerOf(device).destroy(device),
    estimate: (estimate: DriverEstimate, spec: DeviceSpec) => {
      const device = "device" in estimate ? estimate.device : undefined;
      const owner = spec.physical
        ? phones
        : backendOf(device?.backend ?? (spec as VirtualSpec).backend);
      return owner.estimate(estimate as never, spec);
    },
    makeReady: async (device: VirtualDriverDevice, options: Parameters<Driver["makeReady"]>[1]) =>
      ownerOf(device).makeReady(device, options),
    provision: async (spec: VirtualSpec, ...rest: unknown[]) =>
      backendOf(spec.backend).provision(spec, ...(rest as [never])),
    listCatalog: async (catalogOptions?: Parameters<Driver["listCatalog"]>[0]) => {
      if (catalogOptions?.backend !== undefined) {
        return backendOf(catalogOptions.backend).listCatalog(catalogOptions);
      }
      if (options.backends.length === 0) return PHONES_ONLY_CATALOG;
      const settled = await Promise.allSettled(
        options.backends.map((entry) => entry.backend.listCatalog(catalogOptions)),
      );
      const answered = settled.filter((result) => result.status === "fulfilled");
      if (answered.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
      return mergeBackendCatalogs(answered.map((result) => result.value));
    },
    listManaged: async (): Promise<DriverReality> => {
      const settled = await Promise.allSettled(
        options.backends.map((entry) => entry.backend.listManaged()),
      );
      const readings = settled.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failed = options.backends.flatMap((entry, index) =>
        settled[index]!.status === "rejected" ? [entry.id] : [],
      );
      return {
        devices: readings.flatMap((reading) => reading.devices),
        processes: readings.flatMap((reading) => reading.processes),
        unreadableBackends: [...failed, ...(options.notRunning ?? [])],
      };
    },
    shutdown: async (device: VirtualDriverDevice) => ownerOf(device).shutdown(device),
  };

  const emulator = running.get(AVD_BACKEND);
  // why: ADR 0102 §3: seeds, their settles and their sources are the emulator's whatever the order; without that backend a platform has none.
  const seeded = {
    destroySource: async (sourceId: string) => backendOf(AVD_BACKEND).destroySource(sourceId),
    ensureSeed: emulator?.ensureSeed?.bind(emulator),
    listSources: async () => (emulator === undefined ? [] : emulator.listSources()),
    settleSeed: emulator?.settleSeed?.bind(emulator),
  };

  return new Proxy(phones, {
    get(target, key) {
      if (key in seeded) return seeded[key as keyof typeof seeded];
      if (key in routed) return routed[key as keyof typeof routed];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
