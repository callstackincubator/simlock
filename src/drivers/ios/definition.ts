import { join } from "node:path";

import { type DriverConfigEntry } from "../../core/config/index.js";

/** why: the `ios` section whole, as the daemon hands it over: the platform reads no key of its own, and each backend reads its own. */
export type IosSection = Readonly<Record<string, unknown>>;

export function defaultIosDeviceRoot(simlockHome: string): string {
  return join(simlockHome, "devices", "ios");
}

export const iosDriverConfig: DriverConfigEntry<IosSection> = {
  platform: "ios",
  // why: Xcode's own set (`default`) has no owned root, so it shows no deviceRoot.
  settingDefaults: (simlockHome, settings) =>
    settings["deviceSet"] === "default"
      ? {}
      : { deviceRoot: defaultIosDeviceRoot(simlockHome), deviceSet: "simlock" },
  defaults: {},
  validators: {},
};
