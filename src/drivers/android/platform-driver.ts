import type { Driver } from "../../driver-api/index.js";
import type { AndroidPlatformDriverOptions } from "./backend.js";

export function createAndroidPlatformDriver(options: AndroidPlatformDriverOptions): Driver {
  return options.phones;
}
