import type { BackendDefinition } from "../../../../driver-api/index.js";

// why: ADR 0131 §5: a backend with no virtual part is always on, so `ios.virtualDevices` never lists it and its id is no tag; an iPhone's record shows it.
export const devicectlBackendDefinition: BackendDefinition = {
  id: "devicectl",
  platform: "ios",
  unnamedInRows: true,
};
