import type { ZodType } from "zod";

import { parseOsConstraint } from "../../contract/grammar/index.js";
import { capabilityNameSchema } from "../../contract/index.js";
import type { LogLevel } from "../../ports/logging/index.js";
import type { AuthStrategyConfig } from "../../auth/config/index.js";
import {
  capacityStrategyNames,
  capacityStrategyValidator,
  type CapacityStrategyName,
} from "../capacity/index.js";
import {
  DEVICE_CLASSES,
  type BackendDefinition,
  type LeaseIdentity,
  type Platform,
} from "../../driver-api/index.js";
import { alertDestinationsValidator } from "./config-alerts.js";
import {
  ADMISSION_ARGUMENT_MAX_LENGTH,
  ADMISSION_COMMAND_MAX_ENTRIES,
  ADMISSION_TIMEOUT_MAX_MS,
} from "./config-defaults.js";
import {
  GATEWAY_DOWNLOAD_POLICIES,
  LOCAL_LEASES_POLICIES,
  ROUTING_POLICIES,
  type DownloadPolicy,
  type DriverConfigEntry,
  type ModuleConfigEntry,
} from "./config-types.js";
import {
  booleanValue,
  ConfigError,
  integerInRange,
  invalidValue,
  nonNegativeNumber,
  numberAtLeast,
  numberInRange,
  objectValidator,
  positiveInteger,
  positiveNumber,
  requireObject,
  stringUnion,
  stringValue,
  type Validator,
  type Warn,
} from "../../shared/validation/index.js";
import { UPDATE_WINDOW_PATTERN } from "./update-window.js";
import { warmPoolConfigValidator } from "../warm-pool/index.js";

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const DOWNLOAD_POLICIES: readonly DownloadPolicy[] = ["never", "on-request", "always"];
const UPDATE_POLICIES = ["off", "latest", "patch"] as const;
const MAX_UPDATE_MIN_AGE_MS = 2_592_000_000;
const LEASE_IDENTITIES: readonly LeaseIdentity[] = ["reusable", "fresh"];

function wholeNumberFrom(minimum: number, maximum: number): Validator {
  return (value, path) => {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      throw invalidValue(path, `a whole number from ${minimum} to ${maximum}`);
    }
    return value;
  };
}

const updateWindowValue: Validator = (value, path) => {
  const match = typeof value === "string" ? UPDATE_WINDOW_PATTERN.exec(value) : null;
  if (match === null || (match[1] === match[3] && match[2] === match[4])) {
    throw invalidValue(path, "HH:MM-HH:MM in 24-hour local time, two different times");
  }
  return value;
};

const ALLOWED_OS_MAX_LENGTH = 64;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/;
const HEADER_VALUE_PATTERN = /^[\t -~]*$/;
const MAX_HEADERS = 16;
const MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_HEADER_CHARACTERS = 8192;
const SIMLOCK_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "x-simlock-worker-id",
  "x-simlock-worker-label",
  "host",
  "connection",
  "upgrade",
  "origin",
]);

type HeaderEntry = [name: string, text: string];

/**
 * why: Node throws on a header name or value it cannot send, so every such entry is refused
 * here at load, where the operator sees the key, rather than on each dial.
 */
function headersValidator(value: unknown, path: string): Readonly<Record<string, string>> {
  const shape = "an object of header names to text values";
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidValue(path, shape);
  }
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is HeaderEntry => typeof entry[1] === "string")) {
    throw invalidValue(path, shape);
  }
  if (entries.length > MAX_HEADERS) throw invalidValue(path, "at most 16 headers");
  checkHeaderNames(entries, path);
  checkHeaderValues(entries, path);
  for (const [name] of entries) {
    const lower = name.toLowerCase();
    if (SIMLOCK_HEADER_NAMES.has(lower) || lower.startsWith("sec-websocket-")) {
      throw invalidValue(path, `no header Simlock sets itself (${name})`);
    }
  }
  return Object.fromEntries(entries);
}

function admissionCommandValidator(value: unknown, path: string): readonly string[] {
  const shape = `a list of 1 to ${String(ADMISSION_COMMAND_MAX_ENTRIES)} strings of 1 to ${String(ADMISSION_ARGUMENT_MAX_LENGTH)} characters`;
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > ADMISSION_COMMAND_MAX_ENTRIES ||
    !value.every(
      (entry): entry is string =>
        typeof entry === "string" &&
        entry.length >= 1 &&
        entry.length <= ADMISSION_ARGUMENT_MAX_LENGTH,
    )
  ) {
    throw invalidValue(path, shape);
  }
  return value;
}

// why: ADR 0115 §2: an entry of `gateway.downloads.allow` is the one OS grammar's, and its refusal says the grammar's own words.
function allowedOsValidator(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length > ALLOWED_OS_MAX_LENGTH) {
    throw invalidValue(
      path,
      `an OS constraint of at most ${String(ALLOWED_OS_MAX_LENGTH)} characters`,
    );
  }
  const parsed = parseOsConstraint(value);
  if (!parsed.ok) throw new ConfigError(`Invalid config value for "${path}": ${parsed.message}`);
  return value;
}

function admissionTimeoutValidator(value: unknown, path: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > ADMISSION_TIMEOUT_MAX_MS
  ) {
    throw invalidValue(path, `an integer from 1 to ${String(ADMISSION_TIMEOUT_MAX_MS)}`);
  }
  return value;
}

function checkHeaderNames(entries: readonly HeaderEntry[], path: string): void {
  const seen = new Set<string>();
  for (const [name] of entries) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw invalidValue(
        path,
        `a header name of 1 to 100 letters, digits and HTTP name symbols (got ${name})`,
      );
    }
  }
  for (const [name] of entries) {
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw invalidValue(path, `each header name once (got ${name} twice)`);
    seen.add(lower);
  }
}

function checkHeaderValues(entries: readonly HeaderEntry[], path: string): void {
  let total = 0;
  for (const [name, text] of entries) {
    if (text.length > MAX_HEADER_VALUE_LENGTH || !HEADER_VALUE_PATTERN.test(text)) {
      throw invalidValue(
        path,
        `a header value of at most 4096 plain ASCII characters (in ${name})`,
      );
    }
    total += name.length + text.length;
  }
  if (total > MAX_HEADER_CHARACTERS) {
    throw invalidValue(path, "at most 8192 characters of header names and values in all");
  }
}

/**
 * why: The `capacity.config` validator is the selected strategy's own, so a strategy
 * owns its options end to end and nothing here has to know their shape.
 */
export function configValidators(
  strategy: CapacityStrategyName,
  modules: readonly ModuleConfigEntry[],
  authConfigs: readonly AuthStrategyConfig[],
  driverSections: readonly DriverConfigEntry[] = [],
  backends: readonly BackendDefinition[] = [],
): Record<string, Validator> {
  return {
    capabilities: capabilitiesValidator(modules),
    tags: tagsValidator(modules),
    gateway: objectValidator({
      url: stringValue,
      token: stringValue,
      label: stringValue,
      localLeases: stringUnion(LOCAL_LEASES_POLICIES),
      allowDowngrade: booleanValue,
      headers: headersValidator,
      disconnectedRetentionMs: positiveNumber,
      execTimeoutMs: positiveNumber,
      leaseRequestTimeoutMs: positiveNumber,
      routing: stringUnion(ROUTING_POLICIES),
      alerts: objectValidator({ destinations: alertDestinationsValidator }),
      admission: objectValidator({
        command: admissionCommandValidator,
        timeoutMs: admissionTimeoutValidator,
      }),
      downloads: objectValidator({
        policy: stringUnion(GATEWAY_DOWNLOAD_POLICIES),
        allow: objectValidator({ ios: allowedOsValidator, android: allowedOsValidator }),
      }),
    }),
    capacity: objectValidator({
      strategy: stringUnion(capacityStrategyNames),
      config: capacityStrategyValidator(strategy),
    }),
    drivers: driversValidator,
    downloads: objectValidator({
      policy: stringUnion(DOWNLOAD_POLICIES),
      acceptAndroidLicenses: booleanValue,
      timeoutMs: positiveNumber,
    }),
    idle: objectValidator({ shutdownAfterMs: nonNegativeNumber, deleteAfterMs: nonNegativeNumber }),
    update: objectValidator({
      check: booleanValue,
      auto: stringUnion(UPDATE_POLICIES),
      window: updateWindowValue,
      minAgeMs: wholeNumberFrom(0, MAX_UPDATE_MIN_AGE_MS),
      maxUnavailable: wholeNumberFrom(1, 100),
      verify: booleanValue,
    }),
    warmPool: objectValidator({
      ...warmPoolConfigValidator,
      quarantine: objectValidator({
        maxRetries: positiveInteger,
        retryBackoffMs: nonNegativeNumber,
        retryBackoffMultiplier: numberAtLeast(1),
        maxRetryBackoffMs: nonNegativeNumber,
      }),
    }),
    // why: The three pre-ADR-0004 keys (`lease.detachedTtlMs`, `lease.heldTtlBackstopMs`,
    // `lease.heartbeatIntervalMs`) are deliberately absent rather than aliased: `objectValidator`
    // warns about each as an unrecognized key and ignores it, so an old config still boots and
    // gets the new key's default rather than the value it wrote.
    devices: objectValidator({ autoEnroll: booleanValue, deletedRetentionMs: positiveNumber }),
    lease: objectValidator({
      defaultTtlMs: positiveNumber,
      maxTtlMs: positiveNumber,
      identity: objectValidator({
        ios: stringUnion(LEASE_IDENTITIES),
        android: stringUnion(LEASE_IDENTITIES),
      }),
      requestRetentionMs: positiveNumber,
      endedIdRetentionMs: positiveNumber,
      maxRequestRecords: positiveInteger,
      maxPerRequester: maxPerRequesterValidator,
      endWaitMs: endWaitValidator,
      idleAfterMs: idleAfterValidator,
      admission: objectValidator({
        command: admissionCommandValidator,
        timeoutMs: admissionTimeoutValidator,
      }),
    }),
    exec: objectValidator({ timeoutMs: positiveNumber }),
    diskPressure: objectValidator({ freeBytesThreshold: nonNegativeNumber }),
    memoryPressure: objectValidator({
      enabled: booleanValue,
      pauseWarming: memoryPressureRuleValidator,
      pauseNewDevices: memoryPressureRuleValidator,
      clearAfterMs: nonNegativeNumber,
    }),
    eventBuffer: objectValidator({ capacity: positiveInteger }),
    log: objectValidator({ level: stringUnion(LOG_LEVELS), rotateBytes: positiveInteger }),
    eventLog: objectValidator({
      retention: positiveInteger,
      maxBytes: positiveInteger,
    }),
    metrics: objectValidator({ retention: positiveInteger }),
    http: objectValidator({
      enabled: booleanValue,
      host: stringValue,
      port: integerInRange(1, 65535),
      ...Object.fromEntries(authConfigs.map(({ key, schema }) => [key, schemaValidator(schema)])),
    }),
    health: objectValidator({
      enabled: booleanValue,
      probeIntervalMs: positiveNumber,
      stableObservations: positiveInteger,
      maxRecoveryAttempts: positiveInteger,
      recoveryBackoffMs: positiveNumber,
      maxConcurrentRecoveries: positiveInteger,
    }),
    ios: objectValidator({
      ...driverValidators(driverSections, "ios"),
      defaultMode: stringUnion(["slim", "full"]),
      defaultModels: defaultModelsValidator,
      modes: modesValidator,
      virtualDevices: backendListValidator(backends.filter((entry) => entry.platform === "ios")),
      virtualTags: tagsValidator(modules),
    }),
    android: objectValidator({
      ...driverValidators(driverSections, "android"),
      defaultImageTag: imageTagValidator,
      defaultModels: defaultModelsValidator,
      virtualDevices: backendListValidator(
        backends.filter((entry) => entry.platform === "android"),
      ),
      virtualTags: tagsValidator(modules),
    }),
    stalledTransition: objectValidator({
      thresholdMultiplier: numberAtLeast(1),
      minimumThresholdMs: nonNegativeNumber,
    }),
  };
}

const memoryPressureRuleValidator = objectValidator({
  level: stringUnion(["normal", "warn", "critical", "off"]),
  minAvailablePercent: numberInRange(0, 100),
});

// why: ADR 0102 §1: `true` and `false` keep their meaning, and a list names the backends in routing order, each one the registry knows, no id twice.
function backendListValidator(known: readonly BackendDefinition[]): Validator {
  return (value, path) => {
    if (typeof value === "boolean") return value;
    if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
      throw invalidValue(path, "true, false, or a list of 1 to 4 backends");
    }
    const ids = value.map((id) => stringValue(id, path));
    // why: ADR 0131 §5: only a backend with a virtual part may be listed; a physical-only one is always on.
    const knownIds = known.filter((entry) => entry.virtual !== undefined).map((entry) => entry.id);
    for (const [index, id] of ids.entries()) {
      if (ids.indexOf(id) !== index) {
        throw invalidValue(path, `each backend once, "${id}" is listed twice`);
      }
      if (!knownIds.includes(id)) {
        throw invalidValue(
          path,
          `a backend this worker knows (${knownIds.join(", ")}), not "${id}"`,
        );
      }
    }
    return ids;
  };
}

function driverValidators(
  driverSections: readonly DriverConfigEntry[],
  platform: Platform,
): Record<string, Validator> {
  return Object.assign(
    {},
    ...driverSections
      .filter((entry) => entry.platform === platform)
      .map((entry) => entry.validators),
  ) as Record<string, Validator>;
}

function schemaValidator(schema: ZodType): Validator {
  return (value, path) => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    if (issue === undefined) throw invalidValue(path, "a valid value");
    const issuePath = [path, ...issue.path.map(String)].join(".");
    // why: a strategy's own messages are lower-case phrases that finish "expected ..."; zod's built-in ones start with a capital.
    const expected = /^[A-Z]/.test(issue.message)
      ? `a valid value (${issue.message})`
      : issue.message;
    throw invalidValue(issuePath, expected);
  };
}

function capabilitiesValidator(modules: readonly ModuleConfigEntry[]): Validator {
  return (value, path, warn) => {
    const result: Record<string, unknown> = {};
    for (const [name, section] of Object.entries(requireObject(value, path))) {
      const sectionPath = `${path}.${name}`;
      const entry = modules.find((candidate) => candidate.name === name);
      if (entry === undefined) {
        warn(`Unknown config key: "${sectionPath}"`);
        continue;
      }
      const { enabled, ...rest } = requireObject(section, sectionPath);
      result[name] = {
        ...(entry.validator(rest, sectionPath, warn) as Record<string, unknown>),
        ...(enabled === undefined
          ? {}
          : { enabled: booleanValue(enabled, `${sectionPath}.enabled`) }),
      };
    }
    return result;
  };
}

const MAX_TAGS = 8;

/** why: ADR 0091 §1: a tag that names a module would hide that module's real state, so it is refused, also after an update adds such a module. */
function tagsValidator(modules: readonly ModuleConfigEntry[]): Validator {
  return (value, path) => {
    if (!Array.isArray(value)) throw invalidValue(path, "a list of tag names");
    value.forEach((name, index) => {
      if (typeof name !== "string" || !capabilityNameSchema.safeParse(name).success) {
        throw invalidValue(
          `${path}[${String(index)}]`,
          "a name of 1 to 32 lowercase letters, digits and hyphens that starts with a letter",
        );
      }
    });
    const names = value as readonly string[];
    if (names.length > MAX_TAGS) throw invalidValue(path, `at most ${String(MAX_TAGS)} names`);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice !== undefined) {
      throw invalidValue(path, `each name once, "${twice}" is listed twice`);
    }
    const moduleName = names.find((name) => modules.some((entry) => entry.name === name));
    if (moduleName !== undefined) {
      throw invalidValue(path, `no module name, "${moduleName}" names an optional module`);
    }
    return names;
  };
}

/** why: `setTimeout` fires after about 1 ms above this delay, which would end the wait at once. */
const MAXIMUM_TIMER_DELAY_MS = 2_147_483_647;

const endWaitValidator: Validator = (value, path) => {
  const wait = positiveNumber(value, path);
  if (wait > MAXIMUM_TIMER_DELAY_MS) {
    throw invalidValue(path, `a positive number no larger than ${MAXIMUM_TIMER_DELAY_MS}`);
  }
  return wait;
};

/** why: ADR 0094 §3: `0` turns the idle limit off; a limit under a minute would end a lease between two commands of one agent turn. */
const MINIMUM_IDLE_LIMIT_MS = 60_000;

const idleAfterValidator: Validator = (value, path) => {
  if (value === 0) return 0;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MINIMUM_IDLE_LIMIT_MS ||
    value > MAXIMUM_TIMER_DELAY_MS
  ) {
    throw invalidValue(
      path,
      `0 (off), or a whole number from ${MINIMUM_IDLE_LIMIT_MS} to ${MAXIMUM_TIMER_DELAY_MS}`,
    );
  }
  return value;
};

/** why: the bounds of `imageTagSchema` (contract), so a tag the operator sets is one a request could name; the pattern is repeated here, not imported. */
const imageTagValidator: Validator = (value, path) => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
    throw invalidValue(path, "an image tag: 1 to 64 letters, digits, '_', '.' or '-'");
  }
  return value;
};

/** why: ADR 0082 §1: the iOS modes a worker serves are `slim`, `full` or both, each once; a repeat or an unknown name is refused rather than ignored so the list says what the worker does. */
const modesValidator: Validator = (value, path) => {
  const valid =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((mode) => mode === "slim" || mode === "full") &&
    new Set(value).size === value.length;
  if (!valid) throw invalidValue(path, 'a non-empty list of "slim" and "full", each once');
  return value as readonly ("slim" | "full")[];
};

/**
 * why: Each key is a device class and each value one non-empty model name or a non-empty list of
 * them, stored as a list. Any other key is refused rather than warned about: a misspelled class
 * would otherwise leave the operator's preference silently unused.
 */
const defaultModelsValidator: Validator = (value, path) => {
  const object = requireObject(value, path);
  const result: Record<string, readonly string[]> = {};

  for (const [key, names] of Object.entries(object)) {
    const keyPath = `${path}.${key}`;
    if (!(DEVICE_CLASSES as readonly string[]).includes(key)) {
      throw invalidValue(keyPath, `a device class (${DEVICE_CLASSES.join(", ")})`);
    }
    const list = typeof names === "string" ? [names] : names;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isNonEmptyString)) {
      throw invalidValue(keyPath, "a model name or a non-empty list of model names");
    }
    result[key] = list;
  }

  return result;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * why: Checks the shape of `drivers` and nothing else. Every leaf is type-checked, because a
 * config file is hand-edited and a nested object or array there is a mistake worth
 * naming -- but an unrecognised key inside a driver block is deliberately *not* a
 * warning. The core does not know which keys a driver has, and warning about the ones it
 * has not heard of would be the same leak as interpreting them.
 */
const driversValidator: Validator = (value, path) => {
  const drivers = requireObject(value, path);

  return Object.fromEntries(
    Object.entries(drivers).map(([name, block]) => [
      name,
      driverSettings(block, `${path}.${name}`),
    ]),
  );
};

function driverSettings(value: unknown, path: string): Record<string, string | number | boolean> {
  const settings = requireObject(value, path);
  const result: Record<string, string | number | boolean> = {};

  for (const [key, leaf] of Object.entries(settings)) {
    if (typeof leaf !== "string" && typeof leaf !== "number" && typeof leaf !== "boolean") {
      throw invalidValue(`${path}.${key}`, "a string, number, or boolean");
    }

    result[key] = leaf;
  }

  return result;
}

function maxPerRequesterValidator(value: unknown, path: string, warn: Warn): unknown {
  return typeof value === "object" && value !== null
    ? objectValidator({ ios: positiveInteger, android: positiveInteger })(value, path, warn)
    : positiveInteger(value, path);
}
