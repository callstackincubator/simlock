import type { OptionalModuleDefinition } from "../modules/index.js";
import { streamDescriptor, type StreamModuleConfig } from "./definition.js";

// why: the loaders load the module's code, so they sit beside the light definition and never in it;
// a reader of config or routes takes the definition alone.
export const streamModule: OptionalModuleDefinition<StreamModuleConfig> = {
  ...streamDescriptor,
  loadGateway: () => import("./gateway.js"),
  loadWorker: () => import("./worker.js"),
};
