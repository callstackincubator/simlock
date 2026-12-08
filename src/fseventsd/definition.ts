import { objectValidator } from "../shared/validation/index.js";
import type { OptionalModuleDescriptor } from "../modules/index.js";

// why: the module has no keys; a worker reads fseventsd's memory when doctor asks, with nothing to set.
export type FseventsdModuleConfig = Record<string, never>;

export const fseventsdDescriptor: OptionalModuleDescriptor<FseventsdModuleConfig> = {
  config: {
    defaults: {},
    gatewayKeys: [],
    validator: objectValidator({}),
  },
  enabledByDefault: "macos-worker",
  name: "fseventsd",
};
