import type { BackendDefinition, DriverConfigEntry } from "../../../core/config/index.js";

// why: the Redroid backend's light half (ADR 0102 §1): an image is chosen by API level, so a lease request names no image tag.
export const redroidBackendDefinition: BackendDefinition = {
  id: "redroid",
  imageTags: false,
  platform: "android",
};

export interface RedroidSettings {
  readonly bytesPerDevice: number;
  readonly context?: string;
  readonly cpus?: number;
  readonly host?: string;
  readonly memoryMiB?: number;
}

export const redroidDriverConfig: DriverConfigEntry<{ readonly redroid: RedroidSettings }> = {
  defaults: { redroid: { bytesPerDevice: 0 } },
  platform: "android",
  validators: {},
};
