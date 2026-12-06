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
  propertyName?: TsNode;
  isTypeOnly?: boolean;
  moduleSpecifier?: TsNode;
  importClause?: TsNode;
  namedBindings?: TsNode;
  exportClause?: TsNode;
  parseDiagnostics?: { messageText: unknown }[];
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
  flattenDiagnosticMessageText(message: unknown, newLine: string): string;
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

type Resolution = { to: string } | "not-code" | "missing";

/** why: a relative specifier is resolved the way both compilers here do: the file as written; `.js`
 * or `.jsx` as `.ts` or `.tsx`; no extension as `.ts`, `.tsx`, then `/index.ts`, `/index.tsx`. */
function resolveRelative(from: string, specifier: string, known: ReadonlySet<string>): Resolution {
  const base = posix.join(posix.dirname(from), specifier);
  const extension = posix.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  const candidates: Record<string, string[]> = {
    ".ts": [base],
    ".tsx": [base],
    ".js": [`${stem}.ts`, `${stem}.tsx`],
    ".jsx": [`${stem}.tsx`, `${stem}.ts`],
    "": [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`],
  };
  const options = candidates[extension];
  if (options === undefined) return "not-code";
  const found = options.find((candidate) => known.has(candidate));
  return found === undefined ? "missing" : { to: found };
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

function importedNames(clause: TsNode | undefined, ts: TypescriptApi): string[] | undefined {
  if (clause === undefined) return [];
  if (clause.isTypeOnly === true) return undefined;
  const { SyntaxKind } = ts;
  const bindings = clause.namedBindings;
  const names = clause.name === undefined ? [] : ["default"];
  if (bindings?.kind === SyntaxKind["NamespaceImport"]) return [...names, "*"];
  const elements = bindings?.elements ?? [];
  const values = elements.filter((element) => element.isTypeOnly !== true);
  if (clause.name === undefined && elements.length > 0 && values.length === 0) return undefined;
  return [...names, ...values.map((element) => (element.propertyName ?? element.name)?.text ?? "")];
}

function reexportedNames(statement: TsNode, ts: TypescriptApi): string[] | undefined {
  if (statement.isTypeOnly === true) return undefined;
  const clause = statement.exportClause;
  if (clause === undefined || clause.kind === ts.SyntaxKind["NamespaceExport"]) return ["*"];
  const elements = clause.elements ?? [];
  const values = elements.filter((element) => element.isTypeOnly !== true);
  if (elements.length > 0 && values.length === 0) return undefined;
  return values.map((element) => (element.propertyName ?? element.name)?.text ?? "");
}

type ReadFile = Omit<GraphFile, "kind"> & { failures: string[] };

function readFile(
  path: string,
  text: string,
  known: ReadonlySet<string>,
  ts: TypescriptApi,
): ReadFile {
  const { SyntaxKind } = ts;
  const edges: Edge[] = [];
  const values: string[] = [];
  const stars: string[] = [];
  const failures: string[] = [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const [problem] = source.parseDiagnostics ?? [];
  if (problem !== undefined) {
    const message = ts.flattenDiagnosticMessageText(problem.messageText, "\n");
    return { path, edges, values, stars, failures: [`${path} does not parse: ${message}`] };
  }
  const target = (specifier: TsNode | undefined): string | undefined => {
    if (specifier?.text === undefined || !specifier.text.startsWith(".")) return undefined;
    const resolved = resolveRelative(path, specifier.text, known);
    if (resolved === "missing") {
      failures.push(`${path} imports "${specifier.text}", which names no file.`);
    }
    return typeof resolved === "object" ? resolved.to : undefined;
  };
  const addEdge = (edge: Omit<Edge, "to">, specifier: TsNode | undefined): string | undefined => {
    const to = target(specifier);
    if (to !== undefined) edges.push({ ...edge, to });
    return to;
  };

  for (const statement of source.statements ?? []) {
    const isExported = (statement.modifiers ?? []).some(
      (modifier) => modifier.kind === SyntaxKind["ExportKeyword"],
    );
    if (isExported) values.push(...declaredNames(statement, ts));
    if (statement.kind === SyntaxKind["ImportDeclaration"]) {
      const names = importedNames(statement.importClause, ts);
      if (names !== undefined) addEdge({ kind: "import", names }, statement.moduleSpecifier);
    }
    if (statement.kind === SyntaxKind["ExportDeclaration"] && statement.moduleSpecifier) {
      const names = reexportedNames(statement, ts);
      const to =
        names === undefined
          ? undefined
          : addEdge({ kind: "reexport", names }, statement.moduleSpecifier);
      if (to !== undefined && statement.exportClause === undefined) stars.push(to);
      for (const element of statement.exportClause?.elements ?? []) {
        if (element.name?.text !== undefined) values.push(element.name.text);
      }
    }
  }
  const visit = (node: TsNode): void => {
    const [specifier] = node.arguments ?? [];
    if (
      node.kind === SyntaxKind["CallExpression"] &&
      node.expression?.kind === SyntaxKind["ImportKeyword"]
    ) {
      addEdge({ kind: "dynamic", names: [] }, specifier);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { path, edges, values, stars, failures };
}

export type GraphOptions = { isTestFile?: (path: string) => boolean };

export function readRuntimeGraph(
  files: readonly string[],
  read: (file: string) => string,
  _options: GraphOptions = {},
): RuntimeGraph {
  const ts = loadTypescript();
  const known = new Set(files);
  const parsed = new Map<string, GraphFile>();
  const failures: string[] = [];
  for (const file of files) {
    const { failures: found, ...contents } = readFile(file, read(file), known, ts);
    failures.push(...found);
    parsed.set(file, { ...contents, kind: TEST_FILE.test(file) ? "test" : "code" });
  }
  return { files: parsed, failures };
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

/** why: a module is a directory directly under `src/`; a file straight in `src/` belongs to none. */
function moduleOf(path: string): string | undefined {
  const [root, dir, ...rest] = path.split("/");
  return root === "src" && dir !== undefined && rest.length > 0 ? `src/${dir}` : undefined;
}

export type ModuleFigure = { module: string; imports: string[] };

/** why: for every module, the other modules its code files import at run time, by directory name. */
export function moduleFigures(graph: RuntimeGraph): ModuleFigure[] {
  const imports = new Map<string, Set<string>>();
  for (const file of graph.files.values()) {
    const module = moduleOf(file.path);
    if (module === undefined) continue;
    const found = imports.get(module) ?? new Set<string>();
    imports.set(module, found);
    if (file.kind !== "code") continue;
    for (const edge of file.edges) {
      const target = moduleOf(edge.to);
      if (target !== undefined && target !== module) found.add(target.slice("src/".length));
    }
  }
  return [...imports].sort().map(([module, found]) => ({ module, imports: [...found].sort() }));
}

export function reachPercent(_graph: RuntimeGraph): number {
  return 0;
}
