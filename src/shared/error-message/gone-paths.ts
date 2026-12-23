/** why: what a broken service lacks, worded once for `daemon status` and for a command that starts the daemon without it. A `service.json` can be there and unusable, which is as broken as one that is gone. */
export function gonePaths(paths: readonly string[]): string {
  const verb = paths.length === 1 ? "is" : "are";
  const damaged = paths.some((path) => path.endsWith("/service.json")) ? " or damaged" : "";
  return `${paths.join(", ")} ${verb} gone${damaged}`;
}
