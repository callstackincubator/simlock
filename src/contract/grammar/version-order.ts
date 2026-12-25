function split(version: string): { core: number[]; prerelease: string[] } {
  // why: a prerelease may hold hyphens itself, so only the first one splits.
  const [core = "", ...rest] = version.split("-");
  return {
    core: core.split(".").map(Number),
    prerelease: rest.length === 0 ? [] : rest.join("-").split("."),
  };
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right));
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isNewerVersion(candidate: string, running: string): boolean {
  const left = split(candidate);
  const right = split(running);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === 0 && right.prerelease.length > 0;
  }
  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const order = compareIdentifiers(left.prerelease[index] ?? "", right.prerelease[index] ?? "");
    if (order !== 0) return order > 0;
  }
  return left.prerelease.length > right.prerelease.length;
}

/** why: ADR 0147 §7: the one text of a refused older version; `remedy` is what its caller can do about it. */
export function olderVersionMessage(version: string, running: string, remedy: string): string {
  return `simlock ${version} is older than the running ${running}. ${remedy}`;
}

/**
 * why: ADR 0147 §7: `daemon.update` keeps its frozen input, so whoever sends it asks the daemon first and
 * refuses an older version itself. A call that meets a running update follows it, whatever it names: it is
 * sent with that update's version, so one that fails meanwhile never leaves the older version to be installed.
 */
export async function checkDowngrade<Request extends { readonly version?: string | undefined }>(
  request: Request,
  allowDowngrade: boolean | undefined,
  query: () => Promise<{
    readonly version: string;
    readonly update: { readonly to: string } | null;
  }>,
  remedy: string,
): Promise<{ readonly refusal: string } | { readonly request: Request }> {
  const { version } = request;
  if (version === undefined || allowDowngrade === true) return { request };
  const { update, version: running } = await query();
  if (!isNewerVersion(running, version)) return { request };
  return update === null
    ? { refusal: olderVersionMessage(version, running, remedy) }
    : { request: { ...request, version: update.to } };
}
