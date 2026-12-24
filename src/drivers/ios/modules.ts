import type { BackendModule, DeviceDataTable } from "../../driver-api/index.js";
import { devicectlModule } from "./backends/devicectl/index.js";
import { simctlModule } from "./backends/simctl/index.js";
import { iosDeviceDataTableOf } from "./device-data.js";
import type { IosServices } from "./services.js";

/** why: the iOS platform's backends in registration order: the list a new backend adds itself to. */
export const iosBackendModules: readonly BackendModule<IosServices>[] = [
  simctlModule,
  devicectlModule,
];

/** why: S3: the table the production daemon opens and reads is built from this list, so a module added to it brings its device data with no edit of the daemon. */
export const iosDeviceDataTable: DeviceDataTable = iosDeviceDataTableOf(iosBackendModules);
