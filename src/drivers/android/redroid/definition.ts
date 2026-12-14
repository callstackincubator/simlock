import type { BackendDefinition } from "../../../core/config/index.js";

// why: the Redroid backend's light half (ADR 0102 §1): an image is chosen by API level, so a lease request names no image tag.
export const redroidBackendDefinition: BackendDefinition = {
  id: "redroid",
  imageTags: false,
  platform: "android",
};
