import type { LastRelease, ProtocolRange } from "../contract/protocol/index.js";

/**
 * why: ADR 0126 §1: a gateway serves workers of the last release too, so while the record is open it offers
 * them the range from that release's minimum up to its own maximum; a closed record leaves its own range.
 */
export function workerProtocolRange(record: LastRelease, own: ProtocolRange): ProtocolRange {
  return "closed" in record ? own : { max: own.max, min: record.protocol.min };
}
