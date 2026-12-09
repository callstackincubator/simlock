/**
 * why: ADR 0092 §3: the one rule "a name is met", shared by the worker's lease check and the gateway's routing. A name is met by what the worker serves or by a tag of the device to be granted.
 */
export function unmetNames(
  requires: readonly string[],
  held: {
    readonly workerCapabilities: readonly string[];
    readonly deviceTags: readonly string[];
  },
): string[] {
  return requires.filter(
    (name) => !held.workerCapabilities.includes(name) && !held.deviceTags.includes(name),
  );
}
