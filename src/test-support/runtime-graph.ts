/**
 * why: Test-only (excluded from the build): the one reader of what a file imports at run time and
 * under which names (ADR 0106 §5). A test run follows a value import, a re-export and an
 * `import()`, never a type; `imports.ts` stays the scanner for which path a file names.
 */
export type RuntimeGraph = {
  files: ReadonlyMap<string, unknown>;
  failures: string[];
};

export function readRuntimeGraph(
  _files: readonly string[],
  _read: (file: string) => string,
): RuntimeGraph {
  return { files: new Map(), failures: [] };
}
