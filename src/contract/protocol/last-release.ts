import type { ProtocolRange } from "./protocol.js";

/**
 * why: ADR 0126 §1: the last release a gateway still serves, as that release published it. `closed` names why
 * the window is shut, so a gateway offers its workers its own range alone. Not a contract shape: it never
 * travels on the wire (the bump check's `NOT_SHAPES`).
 */
export type LastRelease =
  | {
      readonly version: string;
      readonly oldest: string;
      readonly protocol: ProtocolRange;
    }
  | { readonly closed: string };

export const LAST_RELEASE: LastRelease = {
  version: "0.12.0",
  oldest: "0.12.0",
  protocol: { min: 130, max: 130 },
};
