import type { OptionalModuleDefinition } from "../modules/index.js";
import { inputDescriptor, type InputModuleConfig } from "./definition.js";

// why: the loaders load the module's code, so they sit beside the light definition and never in it;
// a reader of config or routes takes the definition alone.
export const inputModule: OptionalModuleDefinition<InputModuleConfig> = {
  ...inputDescriptor,
  loadGateway: () => import("./gateway.js"),
  loadWorker: () => import("./worker.js"),
};
