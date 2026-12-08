import { agentDeviceDescriptor } from "../agent-device/definition.js";
import { fseventsdDescriptor } from "../fseventsd/definition.js";
import { inputDescriptor } from "../input/definition.js";
import type { OptionalModuleDescriptor } from "../modules/index.js";
import { streamDescriptor } from "../stream/definition.js";
import { tunnelDescriptor } from "../tunnel/definition.js";

export const optionalModuleDescriptors: readonly OptionalModuleDescriptor<unknown>[] = [
  agentDeviceDescriptor as OptionalModuleDescriptor<unknown>,
  fseventsdDescriptor as OptionalModuleDescriptor<unknown>,
  inputDescriptor as OptionalModuleDescriptor<unknown>,
  streamDescriptor as OptionalModuleDescriptor<unknown>,
  tunnelDescriptor as OptionalModuleDescriptor<unknown>,
];
