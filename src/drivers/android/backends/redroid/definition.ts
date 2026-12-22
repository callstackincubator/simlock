import type { DriverConfigEntry } from "../../../../core/config/index.js";
import type { BackendDefinition } from "../../../../driver-api/index.js";
import {
  invalidValue,
  objectValidator,
  positiveInteger,
  positiveNumber,
  stringValue,
  type Validator,
} from "../../../../shared/validation/index.js";

const DEFAULT_BYTES_PER_DEVICE = 1024 ** 3;

export interface RedroidSettings {
  readonly bytesPerDevice: number;
  readonly context?: string;
  readonly cpus?: number;
  readonly host?: string;
  readonly memoryMiB?: number;
}

const COMPONENT_PREFIX = "redroid-";

/** why: I12: a Redroid image is the component `redroid-<API level>`, so the platform driver sends every such id, and no other, to this backend. */
export function isRedroidComponent(component: string): boolean {
  return component.startsWith(COMPONENT_PREFIX);
}

/** why: the API level a `redroid-<API level>` component is the image of. */
export function redroidLevelOf(component: string): string {
  return component.slice(COMPONENT_PREFIX.length);
}

/** why: the one place a Redroid component id is written from an API level, for the definition and for the backend's own messages. */
export function redroidComponentId(level: string): string {
  return `${COMPONENT_PREFIX}${level}`;
}

// why: the Redroid backend's light half (ADR 0102 §1): an image is chosen by API level, so a lease request names no image tag, and its devices count at the operator's `android.redroid.bytesPerDevice`.
export const redroidBackendDefinition: BackendDefinition = {
  deviceNoun: "a Redroid device",
  id: "redroid",
  platform: "android",
  virtual: {
    bytesPerDevice: (settings) =>
      (settings["redroid"] as Partial<RedroidSettings> | undefined)?.bytesPerDevice ??
      DEFAULT_BYTES_PER_DEVICE,
    components: {
      idFor: redroidComponentId,
      owns: isRedroidComponent,
      // why: a receipt of a Redroid image holds the id the engine gave it; an SDK system image's never does.
      ownsReceipt: (receipt) => Object.hasOwn(receipt, "imageId"),
      versionOf: redroidLevelOf,
    },
    imageTags: false,
  },
};

/** why: the `android` section whole carries Redroid's settings under its own key, so the driver reads them here and the composition root names none. */
export function redroidSettingsOf(section: object | undefined): RedroidSettings | undefined {
  return (section as { readonly redroid?: RedroidSettings } | undefined)?.redroid;
}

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
