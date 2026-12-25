// why: ADR 0147 §10: the one reader of node-releases.json in the daemon. The list is data in a JSON
// file because the weekly check (scripts/node-releases-check.mjs) reads the same file and cannot import TypeScript.
import { isNewerVersion } from "../contract/grammar/index.js";
import nodeReleases from "./node-releases.json" with { type: "json" };

interface NodeWithoutFixes {
  readonly reason: string;
  /** why: the version to move to: the line's own fix, or the newest line's when Node dropped the daemon's. */
  readonly version: string;
}

const FIXED_IN = new Map(
  Object.entries(nodeReleases.fixedIn).map(([line, version]) => [Number(line), version]),
);
const NEWEST_LINE = Math.max(...FIXED_IN.keys());

/** why: a line newer than the list, or a version that is no number, is unknown and not a fault, so neither is reported. */
export function nodeWithoutFixes(node: string): NodeWithoutFixes | undefined {
  const line = Number(node.split(".", 1)[0]);
  const fixed = FIXED_IN.get(line);
  if (fixed !== undefined) {
    if (!isNewerVersion(fixed, node)) return undefined;
    return { reason: `which lacks security fixes that Node ${fixed} has`, version: fixed };
  }
  const newest = FIXED_IN.get(NEWEST_LINE);
  if (newest === undefined || !(line < NEWEST_LINE)) return undefined;
  return {
    reason: `and Node no longer supports the ${String(line)} line, so it gets no security fixes`,
    version: newest,
  };
}
