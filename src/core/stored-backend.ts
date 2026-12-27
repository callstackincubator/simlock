import type { DeviceDataTable, Platform } from "../driver-api/index.js";

/** why: ADR 0131 §4: a row may leave its backend's name out, and the platform's table declares whose it then is, so the core names no backend. */
export interface StoredBackends {
  /** why: null for a backend whose rows leave its name out: 0.12.0 stored none there, and after a downgrade it would not count a device with a name among those on a runtime, and would remove the runtime under it. */
  toRow(platform: Platform, physical: boolean, backend: string | undefined): string | null;
  fromRow(platform: Platform, physical: boolean, stored: string | undefined): string | undefined;
}

export function storedBackends(
  deviceData: ReadonlyMap<Platform, Pick<DeviceDataTable, "unnamedBackends">>,
): StoredBackends {
  const unnamed = (platform: Platform, physical: boolean): string | undefined =>
    deviceData.get(platform)?.unnamedBackends?.[physical ? "physical" : "virtual"];
  return {
    fromRow: (platform, physical, stored) => stored ?? unnamed(platform, physical),
    toRow: (platform, physical, backend) =>
      backend === undefined || backend === unnamed(platform, physical) ? null : backend,
  };
}
