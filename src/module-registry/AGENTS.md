# Module registry

Does: lists the optional modules twice: light definitions in this index (`optionalModuleDescriptors`), and with their loaders in `loaders/` (`optionalModules`).

## Rules

- An entry in the index is a module's definition file: plain data importing nothing of its module, even dynamically (`definition-is-light`). The CLI and the OpenAPI spec read only it.
- `loaders/` takes each module's loaders from its index; only the daemon's composition root reads it, and builds its config layers from it. A module is one line in each list, in one order (`src/modules/conformance.test.ts`).
