import type { Config, DriverConfigEntry } from "../core/config/index.js";
import type { BackendDefinition, Platform } from "../driver-api/index.js";
import { androidDriverConfig } from "../drivers/android/definition.js";
import {
  adbBackendDefinition,
  adbDriverConfig,
} from "../drivers/android/backends/adb/definition.js";
import {
  avdBackendDefinition,
  avdDriverConfig,
} from "../drivers/android/backends/avd/definition.js";
import {
  redroidBackendDefinition,
  redroidDriverConfig,
} from "../drivers/android/backends/redroid/definition.js";
import { devicectlBackendDefinition } from "../drivers/ios/backends/devicectl/definition.js";
import {
  simctlBackendDefinition,
  simctlDriverConfig,
} from "../drivers/ios/backends/simctl/definition.js";
import { iosDriverConfig } from "../drivers/ios/definition.js";

// why: ADR 0102 §1 and ADR 0131 §5: every backend of both platforms, in the order a new one is added; a new backend is its folder plus one line here. Only those with a virtual part may be listed in `<platform>.virtualDevices` or are reserved as tags.
export const backendDefinitions: readonly BackendDefinition[] = [
  avdBackendDefinition,
  redroidBackendDefinition,
  adbBackendDefinition,
  simctlBackendDefinition,
  devicectlBackendDefinition,
];

// why: I15: a build that registers its own modules (a test) has those modules' definitions, nothing else; production has the registry's.
export function backendDefinitionsOf(
  modules?: readonly { readonly definition: BackendDefinition }[],
): readonly BackendDefinition[] {
  return modules === undefined ? backendDefinitions : modules.map((module) => module.definition);
}

/**
 * why: I13: the component id a worker's `component.install` takes for a request's runtime: the id its
 * backend gives the version when the request requires that backend, else the version itself. The
 * composition root hands this to the gateway, which names no backend.
 */
export function componentForOf(
  modules?: readonly { readonly definition: BackendDefinition }[],
): (platform: Platform, requires: readonly string[] | undefined, version: string) => string {
  const definitions = backendDefinitionsOf(modules);
  return (platform, requires, version) => {
    const components = definitions.find(
      (definition) =>
        definition.platform === platform &&
        definition.virtual?.components !== undefined &&
        requires?.includes(definition.id) === true,
    )?.virtual?.components;
    return components === undefined ? version : components.idFor(version);
  };
}

/**
 * why: ADR 0102 §5: the backend a request's `requires` names, with whether its devices take an image
 * tag. Only a backend with a virtual part is a name `requires` can mean. The composition root hands
 * this to the gateway's routing, which names no backend.
 */
export function requiredBackendOf(
  modules?: readonly { readonly definition: BackendDefinition }[],
): (
  platform: Platform,
  requires: readonly string[] | undefined,
) => { readonly id: string; readonly imageTags: boolean } | undefined {
  const definitions = backendDefinitionsOf(modules);
  return (platform, requires) => {
    const named = definitions.find(
      (definition) =>
        definition.platform === platform &&
        definition.virtual !== undefined &&
        requires?.includes(definition.id) === true,
    );
    return named?.virtual === undefined
      ? undefined
      : { id: named.id, imageTags: named.virtual.imageTags };
  };
}

export const driverConfigEntries: readonly DriverConfigEntry[] = [
  androidDriverConfig,
  avdDriverConfig,
  adbDriverConfig,
  redroidDriverConfig,
  iosDriverConfig,
  simctlDriverConfig,
];

// why: what `config.get` answers under `drivers`: each driver's own value for a key config.json leaves unset, then the set keys as written.
export function driversWithDefaults(
  drivers: Config["drivers"],
  simlockHome: string,
): Config["drivers"] {
  const result: Record<string, Readonly<Record<string, string | number | boolean>>> = {
    ...drivers,
  };
  for (const entry of driverConfigEntries) {
    // why: a backend's entry (its settings under `android.*` or `ios.*`) has no `drivers.*` defaults, and must not replace the merge its first entry made.
    if (entry.settingDefaults === undefined) continue;
    const settings = drivers[entry.platform] ?? {};
    const defaults = entry.settingDefaults(simlockHome, settings);
    const merged = { ...defaults, ...settings };
    if (Object.keys(merged).length > 0) result[entry.platform] = merged;
  }
  return result;
}

// why: ADR 0134 §6: the settings that show devices in a window, which a service that starts at boot has no screen for. `--at-boot`, setup and `doctor` all read them here.
export function windowSettings(config: Pick<Config, "android" | "ios">): readonly string[] {
  const shows = (platform: object, section: string): boolean => {
    const settings = (platform as Readonly<Record<string, unknown>>)[section];
    return (settings as { readonly headless?: unknown } | undefined)?.headless === false;
  };
  return [
    ...(shows(config.ios, "simulator") ? ["ios.simulator.headless"] : []),
    ...(shows(config.android, "emulator") ? ["android.emulator.headless"] : []),
  ];
}
