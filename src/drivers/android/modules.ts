import type { BackendModule, DeviceDataTable } from "../../driver-api/index.js";
import { adbModule } from "./backends/adb/index.js";
import { avdModule } from "./backends/avd/index.js";
import { redroidModule } from "./backends/redroid/index.js";
import { androidDeviceDataTableOf } from "./device-data.js";
import type { AndroidServices } from "./services.js";

/** why: the Android platform's backends in registration order: the list a new backend adds itself to. */
export const androidBackendModules: readonly BackendModule<AndroidServices>[] = [
  avdModule,
  adbModule,
  redroidModule,
];

/** why: S3 and X21: the table the production daemon opens and reads is built from this list, so a module added to it brings its device data with no edit of the daemon. */
export const androidDeviceDataTable: DeviceDataTable =
  androidDeviceDataTableOf(androidBackendModules);
