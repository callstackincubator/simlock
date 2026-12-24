import type { Config, DriverConfigEntry } from "../core/config/index.js";
import type { BackendDefinition } from "../driver-api/index.js";
import { androidDriverConfig, avdBackendDefinition } from "../drivers/android/definition.js";
import {
  redroidBackendDefinition,
  redroidDriverConfig,
} from "../drivers/android/redroid/definition.js";
import { iosDriverConfig } from "../drivers/ios/definition.js";

// why: ADR 0102 §1: the Android backends an operator may list in `android.virtualDevices`, in the order a new one is added; a new backend is its folder plus one line here.
export const backendDefinitions: readonly BackendDefinition[] = [
  avdBackendDefinition,
  redroidBackendDefinition,
];

// why: I15: a build that registers its own modules (a test) has those modules' definitions, nothing else; production has the registry's.
export function backendDefinitionsOf(
  modules?: readonly { readonly definition: BackendDefinition }[],
): readonly BackendDefinition[] {
  return modules === undefined ? backendDefinitions : modules.map((module) => module.definition);
}

export const driverConfigEntries: readonly DriverConfigEntry[] = [
  androidDriverConfig,
  redroidDriverConfig,
  iosDriverConfig,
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
    // why: a platform's second entry (Redroid's settings, under `android.*`) has no `drivers.*` defaults, and must not replace the merge its first entry made.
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
