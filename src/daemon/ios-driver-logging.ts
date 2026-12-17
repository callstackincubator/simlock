import type { SilenceFailedFact, SlimSkippedFact, WindowFailedFact } from "../drivers/ios/index.js";
import type { Logger } from "../ports/logging/index.js";
import { deviceIdFields, type RegistryDevices } from "./driver-device-id.js";

export function logSilenceFailure(
  logger: Logger,
  registry: RegistryDevices,
): (fact: SilenceFailedFact) => void {
  return (fact) => {
    logger.warn("Could not silence iOS simulator", {
      ...deviceIdFields(registry, "ios", fact.deviceId),
      detail: fact.detail,
    });
  };
}

export function logWindowFailure(
  logger: Logger,
  registry: RegistryDevices,
): (fact: WindowFailedFact) => void {
  return (fact) => {
    logger.warn("Could not open a window for iOS simulator", {
      ...deviceIdFields(registry, "ios", fact.deviceId),
      detail: fact.detail,
    });
  };
}

export function logSlimSkipped(
  logger: Logger,
  registry: RegistryDevices,
): (fact: SlimSkippedFact) => void {
  return (fact) => {
    logger.warn("Skipped iOS device slim", {
      ...deviceIdFields(registry, "ios", fact.deviceId),
      detail: fact.detail,
      reason: fact.reason,
    });
  };
}
