import type { DriverConfigEntry } from "../../../core/config/index.js";
import type { BackendDefinition } from "../../../driver-api/index.js";
import {
  invalidValue,
  objectValidator,
  positiveInteger,
  positiveNumber,
  stringValue,
  type Validator,
} from "../../../shared/validation/index.js";

const DEFAULT_BYTES_PER_DEVICE = 1024 ** 3;

export interface RedroidSettings {
  readonly bytesPerDevice: number;
  readonly context?: string;
  readonly cpus?: number;
  readonly host?: string;
  readonly memoryMiB?: number;
}

// why: the Redroid backend's light half (ADR 0102 §1): an image is chosen by API level, so a lease request names no image tag, and its devices count at the operator's `android.redroid.bytesPerDevice`.
export const redroidBackendDefinition: BackendDefinition = {
  id: "redroid",
  platform: "android",
  virtual: {
    bytesPerDevice: (settings) =>
      (settings["redroid"] as Partial<RedroidSettings> | undefined)?.bytesPerDevice ??
      DEFAULT_BYTES_PER_DEVICE,
    imageTags: false,
  },
};

const contextName: Validator = (value, path) => {
  const text = stringValue(value, path);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(text)) {
    throw invalidValue(
      path,
      "a Docker context name of 1 to 64 letters, digits, dots, dashes or underscores",
    );
  }
  return text;
};

const engineHost: Validator = (value, path) => {
  const text = stringValue(value, path);
  if (!/^(unix|tcp|npipe):\/\/.+$/.test(text) || text.length > 512) {
    throw invalidValue(path, "a unix://, tcp:// or npipe:// URL of at most 512 characters");
  }
  return text;
};

const memoryMiB: Validator = (value, path) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 512) {
    throw invalidValue(path, "an integer of at least 512");
  }
  return value;
};

export const redroidDriverConfig: DriverConfigEntry<{ readonly redroid: RedroidSettings }> = {
  check: (section: { readonly redroid?: RedroidSettings }) => {
    if (section.redroid?.context !== undefined && section.redroid.host !== undefined) {
      throw invalidValue("android.redroid", "context or host, not both");
    }
  },
  defaults: { redroid: { bytesPerDevice: DEFAULT_BYTES_PER_DEVICE } },
  platform: "android",
  validators: {
    redroid: objectValidator({
      bytesPerDevice: positiveInteger,
      context: contextName,
      cpus: positiveNumber,
      host: engineHost,
      memoryMiB,
    }),
  },
};
