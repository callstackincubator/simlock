import type { OptionalModuleDefinition } from "../modules/index.js";
import { tunnelDescriptor, type TunnelModuleConfig } from "./definition.js";

// why: the loaders load the module's code, so they sit beside the light definition and never in it;
// a reader of config or routes takes the definition alone.
export const tunnelModule: OptionalModuleDefinition<TunnelModuleConfig> = {
  ...tunnelDescriptor,
  loadGateway: () => import("./gateway.js"),
  loadWorker: () => import("./worker.js"),
};
