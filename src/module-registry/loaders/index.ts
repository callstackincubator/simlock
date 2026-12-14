import { agentDeviceModule } from "../../agent-device/index.js";
import { fseventsdModule } from "../../fseventsd/index.js";
import { inputModule } from "../../input/index.js";
import type { OptionalModuleDefinition } from "../../modules/index.js";
import { streamModule } from "../../stream/index.js";
import { tunnelModule } from "../../tunnel/index.js";

// why: each entry's loaders reach its module's code, so only the daemon's composition root reads
// this list; a reader of config or routes takes the parent's light `optionalModuleDescriptors`.
export const optionalModules: readonly OptionalModuleDefinition<unknown>[] = [
  agentDeviceModule as OptionalModuleDefinition<unknown>,
  fseventsdModule as OptionalModuleDefinition<unknown>,
  inputModule as OptionalModuleDefinition<unknown>,
  streamModule as OptionalModuleDefinition<unknown>,
  tunnelModule as OptionalModuleDefinition<unknown>,
];
