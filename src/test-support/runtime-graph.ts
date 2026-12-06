/**
 * why: Test-only (excluded from the build): the one reader of what a file imports at run time and
 * under which names (ADR 0106 §5). A test run follows a value import, a re-export and an
 * `import()`, never a type; `imports.ts` stays the scanner for which path a file names.
 */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";

import { srcDir } from "./imports.js";

type TsNode = {
  kind: number;
  text?: string;
  name?: TsNode;
  moduleSpecifier?: TsNode;
  exportClause?: TsNode;
  elements?: TsNode[];
  modifiers?: TsNode[];
  declarationList?: TsNode;
  declarations?: TsNode[];
  statements?: TsNode[];
  expression?: TsNode;
  arguments?: TsNode[];
};

type TypescriptApi = {
  createSourceFile(file: string, text: string, target: number, parents: boolean): TsNode;
  forEachChild(node: TsNode, visit: (child: TsNode) => void): void;
  ScriptTarget: { Latest: number };
  SyntaxKind: Record<string, number>;
};

// why: the project's own `typescript` is the native compiler without the JS API; the parser is the
// `typescript` 6 that `dependency-cruiser` brings (ADR 0027 §4), resolved from that package's folder.
function loadTypescript(): TypescriptApi {
  const cruiser = realpathSync(join(dirname(srcDir), "node_modules", "dependency-cruiser"));
  return createRequire(join(cruiser, "package.json"))("typescript") as TypescriptApi;
}

export type Edge = { to: string; kind: "import" | "reexport" | "dynamic"; names: string[] };

export type GraphFile = {
  path: string;
  kind: "test" | "code";
  edges: Edge[];
  /** why: runtime names the file exports itself, and the files it re-exports every name of. */
  values: string[];
  stars: string[];
};

export type RuntimeGraph = {
  files: ReadonlyMap<string, GraphFile>;
  failures: string[];
};

const TEST_FILE = /\.test\.tsx?$/;

function resolveRelative(
  from: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | undefined {
  const base = posix.join(posix.dirname(from), specifier);
  const asTs = base.replace(/\.js$/, ".ts");
  return known.has(asTs) ? asTs : undefined;
}

function declaredNames(node: TsNode, ts: TypescriptApi): string[] {
  const { SyntaxKind } = ts;
  if (node.kind === SyntaxKind["VariableStatement"]) {
    return (node.declarationList?.declarations ?? []).flatMap((declaration) =>
      declaration.name?.text === undefined ? [] : [declaration.name.text],
    );
  }
  const named = [
    SyntaxKind["FunctionDeclaration"],
    SyntaxKind["ClassDeclaration"],
    SyntaxKind["EnumDeclaration"],
  ];
  return named.includes(node.kind) && node.name?.text !== undefined ? [node.name.text] : [];
}

function readFile(
  path: string,
  text: string,
  known: ReadonlySet<string>,
  ts: TypescriptApi,
): Omit<GraphFile, "kind"> {
  const { SyntaxKind } = ts;
  const edges: Edge[] = [];
  const values: string[] = [];
  const stars: string[] = [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const target = (specifier: TsNode | undefined): string | undefined =>
    specifier?.text === undefined || !specifier.text.startsWith(".")
      ? undefined
      : resolveRelative(path, specifier.text, known);

  for (const statement of source.statements ?? []) {
    const isExported = (statement.modifiers ?? []).some(
      (modifier) => modifier.kind === SyntaxKind["ExportKeyword"],
    );
    if (isExported) values.push(...declaredNames(statement, ts));
    const to = target(statement.moduleSpecifier);
    if (statement.kind === SyntaxKind["ImportDeclaration"] && to !== undefined) {
      edges.push({ to, kind: "import", names: [] });
    }
    if (statement.kind === SyntaxKind["ExportDeclaration"] && to !== undefined) {
      edges.push({ to, kind: "reexport", names: [] });
      if (statement.exportClause === undefined) stars.push(to);
      for (const element of statement.exportClause?.elements ?? []) {
        if (element.name?.text !== undefined) values.push(element.name.text);
      }
    }
  }
  return { path, edges, values, stars };
}

export function readRuntimeGraph(
  files: readonly string[],
  read: (file: string) => string,
): RuntimeGraph {
  const ts = loadTypescript();
  const known = new Set(files);
  const parsed = new Map<string, GraphFile>();
  for (const file of files) {
    parsed.set(file, {
      ...readFile(file, read(file), known, ts),
      kind: TEST_FILE.test(file) ? "test" : "code",
    });
  }
  return { files: parsed, failures: [] };
}

function componentDirs(graph: RuntimeGraph): Set<string> {
  return new Set(
    [...graph.files.keys()]
      .filter((path) => posix.basename(path) === "index.ts")
      .map((path) => posix.dirname(path)),
  );
}

function componentOf(path: string, components: ReadonlySet<string>): string | undefined {
  for (let dir = posix.dirname(path); dir !== "." && dir !== "/"; dir = posix.dirname(dir)) {
    if (components.has(dir)) return dir;
  }
  return undefined;
}

/** why: the runtime names a file exports, `export *` followed and a loop cut where it closes. */
function runtimeNames(graph: RuntimeGraph, path: string, seen = new Set<string>()): Set<string> {
  const file = graph.files.get(path);
  if (file === undefined || seen.has(path)) return new Set();
  seen.add(path);
  const names = new Set(file.values);
  for (const star of file.stars) {
    for (const name of runtimeNames(graph, star, seen)) names.add(name);
  }
  return names;
}

export type IndexFigure = { component: string; names: number; importers: number };

/** why: for every component, how many runtime names its `index.ts` exports and how many other
 * components import that index at run time from a code file. */
export function indexFigures(graph: RuntimeGraph): IndexFigure[] {
  const components = componentDirs(graph);
  const importers = new Map<string, Set<string>>();
  for (const file of graph.files.values()) {
    if (file.kind !== "code") continue;
    const own = componentOf(file.path, components);
    if (own === undefined) continue;
    for (const edge of file.edges) {
      const target = posix.dirname(edge.to);
      if (edge.to !== `${target}/index.ts` || !components.has(target)) continue;
      if (own === target || own.startsWith(`${target}/`)) continue;
      importers.set(target, (importers.get(target) ?? new Set()).add(own));
    }
  }
  return [...components].sort().map((component) => ({
    component,
    names: runtimeNames(graph, `${component}/index.ts`).size,
    importers: importers.get(component)?.size ?? 0,
  }));
}
