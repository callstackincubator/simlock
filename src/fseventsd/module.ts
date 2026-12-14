import type { OptionalModuleDefinition } from "../modules/index.js";
import { fseventsdDescriptor, type FseventsdModuleConfig } from "./definition.js";

// why: the loaders load the module's code, so they sit beside the light definition and never in it;
// a reader of config or routes takes the definition alone.
export const fseventsdModule: OptionalModuleDefinition<FseventsdModuleConfig> = {
  ...fseventsdDescriptor,
  loadWorker: () => import("./worker.js"),
};
