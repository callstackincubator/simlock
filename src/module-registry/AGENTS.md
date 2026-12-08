# Module registry

Does: lists the optional modules, agent-device first: their light definitions (`optionalModuleDescriptors`, this index) and, in the child `loaders/`, the same modules with their loaders (`optionalModules`).

## Rules

- An entry in the index is a module's definition file: plain data, which imports nothing of its module, not even by dynamic import (dependency rule `definition-is-light`). The CLI and the OpenAPI document read only it.
- `loaders/` takes each module's definition with its loaders from the module's index; only the daemon's composition root reads it, and builds its config layers from it. A module is one line in each list, in the same order (`src/modules/conformance.test.ts`).
