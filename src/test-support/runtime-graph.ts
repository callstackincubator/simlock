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
  isExportEquals?: boolean;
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
  /** why: `other` is a file whose name says test but that no test project runs (a timing file);
   * `support` is test-only help. Only `test` and `code` count in the figures. */
  kind: "test" | "support" | "code" | "other";
  edges: Edge[];
  /** why: runtime names the file exports itself, and the files it re-exports every name of. */
  values: string[];
  /** why: `export { imported as exported } from to`; a runtime name only when `to` exports a value. */
  named: { exported: string; imported: string; to: string }[];
  stars: string[];
};

export type RuntimeGraph = {
  files: ReadonlyMap<string, GraphFile>;
  failures: string[];
};

const DEFAULT_TEST_FILE = /\.test\.tsx?$/;
const TEST_NAMED = /\.(?:test|spec)\./;
const SUPPORT_NAMED = /^(?:test-.*\.tsx?|testing\.ts)$/;

function kindOf(path: string, isTestFile: (path: string) => boolean): GraphFile["kind"] {
  if (isTestFile(path)) return "test";
  if (TEST_NAMED.test(posix.basename(path))) return "other";
  const support =
    SUPPORT_NAMED.test(posix.basename(path)) ||
    path.startsWith("src/test-support/") ||
    path.startsWith("ui/src/test/");
  return support ? "support" : "code";
}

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

/** why: every name a binding declares, a destructuring pattern's included. */
function boundNames(name: TsNode | undefined): string[] {
  if (name === undefined) return [];
  if (name.text !== undefined) return [name.text];
  return (name.elements ?? []).flatMap((element) => boundNames(element.name));
}

function declaredNames(node: TsNode, ts: TypescriptApi): string[] {
  const { SyntaxKind } = ts;
  if (node.kind === SyntaxKind["VariableStatement"]) {
    return (node.declarationList?.declarations ?? []).flatMap((declaration) =>
      boundNames(declaration.name),
    );
  }
  const named = [
    SyntaxKind["FunctionDeclaration"],
    SyntaxKind["ClassDeclaration"],
    SyntaxKind["EnumDeclaration"],
  ];
  return named.includes(node.kind) && node.name?.text !== undefined ? [node.name.text] : [];
}

/** why: the elements a run keeps; `undefined` when the list names types only, which a compiler
 * erases along with its import. */
function valueElements(elements: TsNode[]): TsNode[] | undefined {
  const values = elements.filter((element) => element.isTypeOnly !== true);
  return elements.length > 0 && values.length === 0 ? undefined : values;
}

const sourceName = (element: TsNode): string => (element.propertyName ?? element.name)?.text ?? "";

function bindingNames(bindings: TsNode | undefined, ts: TypescriptApi): string[] | undefined {
  if (bindings?.kind === ts.SyntaxKind["NamespaceImport"]) return ["*"];
  return valueElements(bindings?.elements ?? [])?.map(sourceName);
}

function importedNames(clause: TsNode | undefined, ts: TypescriptApi): string[] | undefined {
  if (clause === undefined) return [];
  if (clause.isTypeOnly === true) return undefined;
  const defaults = clause.name === undefined ? [] : ["default"];
  const named = bindingNames(clause.namedBindings, ts);
  if (named !== undefined) return [...defaults, ...named];
  return defaults.length > 0 ? defaults : undefined;
}

function reexportedNames(statement: TsNode, ts: TypescriptApi): string[] | undefined {
  if (statement.isTypeOnly === true) return undefined;
  const clause = statement.exportClause;
  if (clause === undefined || clause.kind === ts.SyntaxKind["NamespaceExport"]) return ["*"];
  return valueElements(clause.elements ?? [])?.map(sourceName);
}

type ReadFile = Omit<GraphFile, "kind"> & { failures: string[] };

type Collector = {
  file: ReadFile;
  ts: TypescriptApi;
  localTypes: ReadonlySet<string>;
  addEdge: (edge: Omit<Edge, "to">, specifier: TsNode | undefined) => string | undefined;
};

function namedReexports(clause: TsNode | undefined, to: string): GraphFile["named"] {
  return (clause?.elements ?? []).flatMap((element) => {
    const exported = element.name?.text;
    return element.isTypeOnly === true || exported === undefined
      ? []
      : [{ exported, imported: sourceName(element), to }];
  });
}

/** why: the names a re-export from a package publishes: the package is no file in the graph, so
 * each name not marked as a type counts as a value. */
function packageReexports(statement: TsNode, ts: TypescriptApi): string[] {
  const clause = statement.exportClause;
  if (clause?.kind === ts.SyntaxKind["NamespaceExport"]) return [clause?.name?.text ?? ""];
  return namedReexports(clause, "").map(({ exported }) => exported);
}

function collectReexport(statement: TsNode, { file, ts, addEdge }: Collector): void {
  const names = reexportedNames(statement, ts);
  if (names === undefined) return;
  const to = addEdge({ kind: "reexport", names }, statement.moduleSpecifier);
  const isPackage = statement.moduleSpecifier?.text?.startsWith(".") === false;
  if (isPackage) file.values.push(...packageReexports(statement, ts));
  if (to === undefined) return;
  const clause = statement.exportClause;
  if (clause === undefined) file.stars.push(to);
  if (clause?.kind === ts.SyntaxKind["NamespaceExport"]) file.values.push(clause?.name?.text ?? "");
  file.named.push(...namedReexports(clause, to));
}

/** why: the names `export { a, b as c }` publishes from this file, except those it declares as a
 * type or imports as one: a compiler erases them, and the file holds no other proof. */
function localExports(statement: TsNode, { localTypes }: Collector): string[] {
  if (statement.isTypeOnly === true) return [];
  return (statement.exportClause?.elements ?? []).flatMap((element) => {
    const exported = element.name?.text;
    const local = sourceName(element);
    return element.isTypeOnly === true || exported === undefined || localTypes.has(local)
      ? []
      : [exported];
  });
}

const hasModifier = (statement: TsNode, kind: number | undefined): boolean =>
  (statement.modifiers ?? []).some((modifier) => modifier.kind === kind);

/** why: the runtime names a statement exports from this file itself: its declarations, a default,
 * and an `export { a, b as c }` list. */
function ownExports(statement: TsNode, collector: Collector): string[] {
  const { SyntaxKind } = collector.ts;
  const isDefault = hasModifier(statement, SyntaxKind["DefaultKeyword"]);
  const isAssignment =
    statement.kind === SyntaxKind["ExportAssignment"] && statement.isExportEquals !== true;
  if (isDefault || isAssignment) return ["default"];
  if (hasModifier(statement, SyntaxKind["ExportKeyword"])) {
    return declaredNames(statement, collector.ts);
  }
  const isList = statement.kind === SyntaxKind["ExportDeclaration"] && !statement.moduleSpecifier;
  return isList ? localExports(statement, collector) : [];
}

function collectStatement(statement: TsNode, collector: Collector): void {
  const { file, ts, addEdge } = collector;
  const { SyntaxKind } = ts;
  file.values.push(...ownExports(statement, collector));
  if (statement.kind === SyntaxKind["ImportDeclaration"]) {
    const names = importedNames(statement.importClause, ts);
    if (names !== undefined) addEdge({ kind: "import", names }, statement.moduleSpecifier);
  }
  if (statement.kind === SyntaxKind["ExportDeclaration"] && statement.moduleSpecifier) {
    collectReexport(statement, collector);
  }
}

function collectDynamicImports(node: TsNode, collector: Collector): void {
  const { ts, addEdge } = collector;
  const [specifier] = node.arguments ?? [];
  if (
    node.kind === ts.SyntaxKind["CallExpression"] &&
    node.expression?.kind === ts.SyntaxKind["ImportKeyword"]
  ) {
    addEdge({ kind: "dynamic", names: [] }, specifier);
  }
  ts.forEachChild(node, (child) => collectDynamicImports(child, collector));
}

/** why: the names a type-only import brings in, whole clause or single specifier. */
function typeImports(clause: TsNode | undefined): string[] {
  if (clause === undefined) return [];
  const whole = clause.isTypeOnly === true;
  const bound = clause.namedBindings?.elements ?? [];
  const named = bound.filter((element) => whole || element.isTypeOnly === true);
  const identifiers = [...(whole ? [clause.name] : []), ...named.map((element) => element.name)];
  return identifiers.flatMap((identifier) =>
    identifier?.text === undefined ? [] : [identifier.text],
  );
}

/** why: the names a file declares as an interface or type alias, or imports as a type. */
function typeNames(statements: TsNode[], ts: TypescriptApi): Set<string> {
  const { SyntaxKind } = ts;
  const declared = [SyntaxKind["InterfaceDeclaration"], SyntaxKind["TypeAliasDeclaration"]];
  const names = new Set<string>();
  for (const statement of statements) {
    if (declared.includes(statement.kind)) names.add(statement.name?.text ?? "");
    if (statement.kind === SyntaxKind["ImportDeclaration"]) {
      for (const name of typeImports(statement.importClause)) names.add(name);
    }
  }
  return names;
}

function readFile(
  path: string,
  text: string,
  known: ReadonlySet<string>,
  ts: TypescriptApi,
): ReadFile {
  const file: ReadFile = { path, edges: [], values: [], named: [], stars: [], failures: [] };
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const [problem] = source.parseDiagnostics ?? [];
  if (problem !== undefined) {
    const message = ts.flattenDiagnosticMessageText(problem.messageText, "\n");
    file.failures.push(`${path} does not parse: ${message}`);
    return file;
  }
  const addEdge: Collector["addEdge"] = (edge, specifier) => {
    if (specifier?.text === undefined || !specifier.text.startsWith(".")) return undefined;
    const resolved = resolveRelative(path, specifier.text, known);
    if (resolved === "missing") {
      file.failures.push(`${path} imports "${specifier.text}", which names no file.`);
    }
    if (typeof resolved !== "object") return undefined;
    file.edges.push({ ...edge, to: resolved.to });
    return resolved.to;
  };
  const localTypes = typeNames(source.statements ?? [], ts);
  const collector: Collector = { file, ts, localTypes, addEdge };
  for (const statement of source.statements ?? []) collectStatement(statement, collector);
  collectDynamicImports(source, collector);
  return file;
}

export type GraphOptions = { isTestFile?: (path: string) => boolean };

export function readRuntimeGraph(
  files: readonly string[],
  read: (file: string) => string,
  options: GraphOptions = {},
): RuntimeGraph {
  const isTestFile = options.isTestFile ?? ((path: string) => DEFAULT_TEST_FILE.test(path));
  const ts = loadTypescript();
  const known = new Set(files);
  const parsed = new Map<string, GraphFile>();
  const failures: string[] = [];
  for (const file of files) {
    const { failures: found, ...contents } = readFile(file, read(file), known, ts);
    failures.push(...found);
    parsed.set(file, { ...contents, kind: kindOf(file, isTestFile) });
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

/** why: the runtime names a file exports: its own values, the names it re-exports that the other
 * file holds as a value, and every name of a file it `export *`s; a loop is cut where it closes. */
function runtimeNames(
  graph: RuntimeGraph,
  path: string,
  cache = new Map<string, Set<string>>(),
  inProgress = new Set<string>(),
): Set<string> {
  const cached = cache.get(path);
  const file = graph.files.get(path);
  if (cached !== undefined) return cached;
  if (file === undefined || inProgress.has(path)) return new Set();
  inProgress.add(path);
  const names = new Set(file.values);
  for (const { exported, imported, to } of file.named) {
    if (runtimeNames(graph, to, cache, inProgress).has(imported)) names.add(exported);
  }
  for (const star of file.stars) {
    for (const name of runtimeNames(graph, star, cache, inProgress)) names.add(name);
  }
  inProgress.delete(path);
  cache.set(path, names);
  return names;
}

export type IndexFigure = { component: string; names: number; importers: number };

/** why: the component whose `index.ts` an edge targets, unless the importer sits in or under it. */
function indexImportedBy(
  own: string,
  to: string,
  components: ReadonlySet<string>,
): string | undefined {
  const target = posix.dirname(to);
  const isIndex = to === `${target}/index.ts` && components.has(target);
  return isIndex && own !== target && !own.startsWith(`${target}/`) ? target : undefined;
}

/** why: for each component, the other components that hold a code file with a run-time edge to
 * its `index.ts`. */
function importersOf(
  graph: RuntimeGraph,
  components: ReadonlySet<string>,
): Map<string, Set<string>> {
  const importers = new Map<string, Set<string>>();
  for (const file of graph.files.values()) {
    const own = file.kind === "code" ? componentOf(file.path, components) : undefined;
    for (const { to } of own === undefined ? [] : file.edges) {
      const target = indexImportedBy(own ?? "", to, components);
      if (target !== undefined)
        importers.set(target, (importers.get(target) ?? new Set()).add(own ?? ""));
    }
  }
  return importers;
}

/** why: for every component, how many runtime names its `index.ts` exports and how many other
 * components import that index at run time from a code file. */
export function indexFigures(graph: RuntimeGraph): IndexFigure[] {
  const components = componentDirs(graph);
  const importers = importersOf(graph, components);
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

/** why: a test run loads the file it names and, through every edge, everything behind it. */
function closure(graph: RuntimeGraph, start: string): Set<string> {
  const reached = new Set([start]);
  const queue = [start];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const edge of graph.files.get(next)?.edges ?? []) {
      if (reached.has(edge.to)) continue;
      reached.add(edge.to);
      queue.push(edge.to);
    }
  }
  return reached;
}

export type IndexLoads = { component: string; importers: number; loads: string[] };

/** why: where a loaded file counts in ADR 0111 §2: its component, else its top-level directory
 * under `src/` (`src/daemon` has no index), else nowhere. */
const unitOf = (path: string, components: ReadonlySet<string>): string | undefined =>
  componentOf(path, components) ?? moduleOf(path);

/** why: ADR 0111 §2, for every component, how many other components import its index at run time
 * and which other components that index loads, its own nested components left out. */
export function indexLoads(graph: RuntimeGraph): IndexLoads[] {
  const components = componentDirs(graph);
  const importers = importersOf(graph, components);
  return [...components].sort().map((component) => {
    const loads = new Set<string>();
    for (const path of closure(graph, `${component}/index.ts`)) {
      if (graph.files.get(path)?.kind !== "code") continue;
      const unit = unitOf(path, components);
      if (unit !== undefined && unit !== component && !unit.startsWith(`${component}/`))
        loads.add(unit);
    }
    return {
      component,
      importers: importers.get(component)?.size ?? 0,
      loads: [...loads].sort(),
    };
  });
}

/** why: ADR 0106 §3 as ADR 0111 §1 narrows it, the mean over every code file of the share of test
 * files that load it, as a percentage rounded to two decimals. */
export function reachPercent(graph: RuntimeGraph): number {
  const files = [...graph.files.values()];
  const tests = files.filter(({ kind }) => kind === "test");
  const code = files.filter(({ kind }) => kind === "code");
  if (tests.length === 0 || code.length === 0) return 0;
  const reaching = new Map<string, number>();
  for (const test of tests) {
    for (const path of closure(graph, test.path)) reaching.set(path, (reaching.get(path) ?? 0) + 1);
  }
  const shares = code.map(({ path }) => (reaching.get(path) ?? 0) / tests.length);
  const mean = (shares.reduce((sum, share) => sum + share, 0) / code.length) * 100;
  return Math.round(mean * 100) / 100;
}
