import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, matchesGlob } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  type RuntimeGraph,
  indexFigures,
  indexLoads,
  moduleFigures,
  readRuntimeGraph,
  reachPercent,
} from "./test-support/runtime-graph.js";

type Known = {
  reachPercent: number;
  wideIndexes: Record<string, number>;
  busyModules: Record<string, number>;
  indexLoads: Record<string, string[]>;
};

const MAX_NAMES = 25;
const MAX_IMPORTERS = 5;

type Finding = {
  path: string;
  count: number;
  over: boolean;
  unlisted: string;
  grown: (listed: number) => string;
};

const staleLine = (path: string, listed: number, now: number): string =>
  `${path} is listed at ${listed} and now has ${now}: lower its count in .structure-known.json to ${now}.`;

const unneededLine = (path: string): string =>
  `${path} is listed in .structure-known.json and is within its limit or gone: remove it.`;

const GROWTH = "raise its count in .structure-known.json in this change (ADR 0106 §4)";

/** why: ADR 0106 §4, the one rule for both lists: an entry may not grow, follows the real count
 * down, and leaves when it is within its limit or gone. */
const listedFailures = (findings: Finding[], listed: Record<string, number>): string[] => {
  const over = new Set(findings.filter(({ over }) => over).map(({ path }) => path));
  const found = findings
    .filter(({ over }) => over)
    .flatMap(({ path, count, unlisted, grown }) => {
      const listedAt = listed[path];
      if (listedAt === undefined) return [unlisted];
      if (count > listedAt) return [grown(listedAt)];
      return count < listedAt ? [staleLine(path, listedAt, count)] : [];
    });
  const unneeded = Object.keys(listed)
    .filter((path) => !over.has(path))
    .map(unneededLine);
  return [...found, ...unneeded];
};

const wideFindings = (graph: RuntimeGraph): Finding[] =>
  indexFigures(graph).map((figure) => ({
    path: figure.component,
    count: figure.names,
    over: figure.names > MAX_NAMES && figure.importers > MAX_IMPORTERS,
    unlisted: `${figure.component}/index.ts exports ${figure.names} runtime names and ${figure.importers} components import it; at most ${MAX_NAMES}. Split the component (ADR 0106 §1).`,
    grown: (listed) =>
      `${figure.component}/index.ts exports ${figure.names} runtime names and is listed at ${listed}; it may not grow. Split it, or ${GROWTH}.`,
  }));

const HOSTS = new Set(["src/daemon", "src/cli"]);
const MAX_MODULES = 6;

const busyFindings = (graph: RuntimeGraph): Finding[] =>
  moduleFigures(graph).map(({ module, imports }) => ({
    path: module,
    count: imports.length,
    over: !HOSTS.has(module) && imports.length > MAX_MODULES,
    unlisted: `${module} imports ${imports.length} modules at run time (${imports.join(", ")}); a module that is not a host may import at most ${MAX_MODULES} (ADR 0106 §2).`,
    grown: (listed) =>
      `${module} imports ${imports.length} modules at run time and is listed at ${listed}; it may not grow. Remove an import, or ${GROWTH}.`,
  }));

const REACH_SLACK_HUNDREDTHS = 20;

const reachFailures = (graph: RuntimeGraph, recorded: number): string[] => {
  const figure = reachPercent(graph);
  const moved = Math.round(figure * 100) - Math.round(recorded * 100);
  if (moved > REACH_SLACK_HUNDREDTHS) {
    return [
      `a change to one code file reruns ${figure.toFixed(2)}% of the test files on average; ${recorded.toFixed(2)}% is recorded and it may rise by at most 0.2. Lower it, or raise reachPercent in .structure-known.json in this change (ADR 0111 §1).`,
    ];
  }
  if (moved < -REACH_SLACK_HUNDREDTHS) {
    return [
      `a change to one code file reruns ${figure.toFixed(2)}% of the test files on average, more than 0.2 under the recorded ${recorded.toFixed(2)}%: set reachPercent in .structure-known.json to ${figure.toFixed(2)}.`,
    ];
  }
  return [];
};

/** why: ADR 0111 §2, a shared component is one more than one other component imports. */
const MIN_SHARED_IMPORTERS = 2;

/** why: ADR 0111 §2, a shared index loads only the components listed for it; a listed one it no
 * longer loads, and the entry of a component no longer shared, leave the list. */
const loadFailures = (graph: RuntimeGraph, listed: Record<string, string[]>): string[] => {
  const figures = indexLoads(graph);
  const shared = new Set(
    figures
      .filter(({ importers }) => importers >= MIN_SHARED_IMPORTERS)
      .map(({ component }) => component),
  );
  const found = figures
    .filter(({ component }) => shared.has(component))
    .flatMap(({ component, importers, loads }) => {
      const known = listed[component] ?? [];
      const added = loads.filter((unit) => !known.includes(unit));
      const gone = known.filter((unit) => !loads.includes(unit));
      return [
        ...(added.length === 0
          ? []
          : [
              `${component}/index.ts, which ${importers} components import, now loads ${added.join(", ")} at run time, which indexLoads does not list for it. Cut the import that brings it in, or add it to ${component}'s list in .structure-known.json in this change (ADR 0111 §2).`,
            ]),
        ...(gone.length === 0
          ? []
          : [
              `${component}/index.ts no longer loads ${gone.join(", ")}: remove it from ${component}'s list in indexLoads in .structure-known.json.`,
            ]),
      ];
    });
  const unneeded = Object.keys(listed)
    .filter((component) => !shared.has(component))
    .map(
      (component) =>
        `${component} is listed in indexLoads in .structure-known.json and is no longer imported by more than one component, or gone: remove it.`,
    );
  return [...found, ...unneeded];
};

const structureFailures = (graph: RuntimeGraph, known: Known): string[] => [
  ...graph.failures,
  ...reachFailures(graph, known.reachPercent),
  ...listedFailures(wideFindings(graph), known.wideIndexes),
  ...listedFailures(busyFindings(graph), known.busyModules),
  ...loadFailures(graph, known.indexLoads),
];

const NOTHING_LISTED: Known = {
  reachPercent: 0,
  wideIndexes: {},
  busyModules: {},
  indexLoads: {},
};

// why: these tests are about a limit, not about the reach figure, so they record the figure the
// graph has and leave it unmoved.
const recordingReach = (graph: RuntimeGraph, known: Known): Known => ({
  ...known,
  reachPercent: reachPercent(graph),
});

const graphOf = (sources: Record<string, string>): RuntimeGraph =>
  readRuntimeGraph(Object.keys(sources), (file) => sources[file] ?? "");

const names = (count: number, prefix = "v"): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);

type WideIndex = {
  values: number;
  types?: number;
  viaStar?: boolean;
  components: number;
  testFiles?: number;
  dir?: string;
};

const posixRelative = (dir: string): string => `../${dir.slice("src/".length)}`;

// why: a component (`src/lib` unless `dir`) whose index exports `values` runtime names, imported
// by `components` other components and `testFiles` test files, each importing one name.
const wideIndexSources = (spec: WideIndex): Record<string, string> => {
  const dir = spec.dir ?? "src/lib";
  const toIndex = `${posixRelative(dir)}/index.js`;
  const own = names(spec.values)
    .map((name) => `export const ${name} = 1;`)
    .join("\n");
  const types = names(spec.types ?? 0, "T")
    .map((name) => `export interface ${name} {}`)
    .join("\n");
  const sources: Record<string, string> = spec.viaStar
    ? { [`${dir}/index.ts`]: `export * from "./all.js";\n`, [`${dir}/all.ts`]: own }
    : { [`${dir}/index.ts`]: `${own}\n${types}\n` };
  for (let index = 1; index <= spec.components; index += 1) {
    sources[`src/user${index}/index.ts`] =
      `import { v1 } from "${toIndex}";\nexport const used = v1;\n`;
  }
  for (let index = 1; index <= (spec.testFiles ?? 0); index += 1) {
    sources[`src/checks/t${index}.test.ts`] = `import { v1 } from "${toIndex}";\nv1;\n`;
  }
  return sources;
};

const wideLine = (path: string, runtimeNames: number, importers: number): string =>
  `${path}/index.ts exports ${runtimeNames} runtime names and ${importers} components import it; at most 25. Split the component (ADR 0106 §1).`;

describe("structure check: a widely imported index", () => {
  it("fails a push that leaves an index imported by more than 5 components exporting more than 25 runtime names", () => {
    const cases: [string, WideIndex, string[]][] = [
      ["26 names, 6 components", { values: 26, components: 6 }, [wideLine("src/lib", 26, 6)]],
      ["25 names, 6 components", { values: 25, components: 6 }, []],
      ["26 names, 5 components", { values: 26, components: 5 }, []],
      ["26 exports, 2 of them types", { values: 24, types: 2, components: 6 }, []],
      [
        "26 names through export *",
        { values: 26, viaStar: true, components: 6 },
        [wideLine("src/lib", 26, 6)],
      ],
      ["5 components and 3 test files", { values: 26, components: 5, testFiles: 3 }, []],
    ];
    for (const [label, spec, expected] of cases) {
      const graph = graphOf(wideIndexSources(spec));
      const failures = structureFailures(graph, recordingReach(graph, NOTHING_LISTED));
      expect(failures, label).toEqual(expected);
    }

    const spellings = (declared: string, exported: string): Record<string, string> => ({
      ...wideIndexSources({ values: 0, components: 6 }),
      "src/lib/index.ts": `${declared}\n${exported}\n`,
    });
    const own = names(23).map((name) => `const ${name} = 1;`);
    const spelled: [string, Record<string, string>, string[]][] = [
      [
        "26 names in a local export list, a destructuring and a default",
        spellings(
          [...own, "const o = { d1: 1, d2: 2 };", "const { d1, d2 } = o;"].join("\n"),
          `export { ${names(23).join(", ")} };\nexport { d1, d2 as e2 };\nexport default 5;\n`,
        ),
        [wideLine("src/lib", 26, 6)],
      ],
      [
        "26 names of which a local interface and a type import are listed in an export list",
        spellings(
          [
            ...own,
            "interface I {}",
            "import type { J } from 'x';",
            "import { type L } from 'x';",
          ].join("\n"),
          `export { ${names(23).join(", ")}, type K, I, J, L };\nexport const a = 1, b = 2;\nexport default 5;\n`,
        ),
        [wideLine("src/lib", 26, 6)],
      ],
    ];
    const exported = (count: number) => names(count).map((name) => `export const ${name} = 1;`);
    const reexported = (lines: string[], files: Record<string, string> = {}) => ({
      ...wideIndexSources({ values: 0, components: 6 }),
      ...files,
      "src/lib/index.ts": `${lines.join("\n")}\n`,
    });
    spelled.push(
      [
        "27 names of which 2 are re-exported from a package and 1 as a namespace",
        reexported([
          ...exported(24),
          'export { p1, p2, type P3 } from "zod";',
          'export * as ns from "zod";',
        ]),
        [wideLine("src/lib", 27, 6)],
      ],
      [
        "26 names of which 1 is a namespace re-export of a file",
        reexported([...exported(25), 'export * as ns from "./x.js";'], { "src/lib/x.ts": "" }),
        [wideLine("src/lib", 26, 6)],
      ],
      [
        "24 names and 2 re-exports of names a file holds as types",
        reexported([...exported(24), 'export { T1, T2 } from "./types.js";'], {
          "src/lib/types.ts": "export interface T1 {}\nexport type T2 = 1;\n",
        }),
        [],
      ],
    );
    for (const [label, sources, expected] of spelled) {
      const graph = graphOf(sources);
      expect(structureFailures(graph, recordingReach(graph, NOTHING_LISTED)), label).toEqual(
        expected,
      );
    }

    const importing = (
      importer: string,
      specifier: string,
      extra: Record<string, string> = {},
    ) => ({
      ...wideIndexSources({ values: 26, components: 5 }),
      ...extra,
      [importer]: `import { v1 } from "${specifier}";\nv1;\n`,
    });
    const importers: [string, Record<string, string>][] = [
      [
        "5 components and a test file in a sixth",
        importing("src/user6/a.test.ts", "../lib/index.js", {
          "src/user6/index.ts": "export {};\n",
        }),
      ],
      [
        "5 components and a file of the index's own directory",
        importing("src/lib/own.ts", "./index.js"),
      ],
      [
        "5 components and a nested component of the index's directory",
        importing("src/lib/sub/index.ts", "../index.js"),
      ],
    ];
    for (const [label, sources] of importers) {
      const graph = graphOf(sources);
      expect(structureFailures(graph, recordingReach(graph, NOTHING_LISTED)), label).toEqual([]);
    }

    const nested = {
      ...wideIndexSources({ values: 26, components: 6, dir: "src/outer/inner" }),
      "src/outer/index.ts": `export const o1 = 1;\n`,
    };
    const nestedGraph = graphOf(nested);
    expect(
      structureFailures(nestedGraph, recordingReach(nestedGraph, NOTHING_LISTED)),
      "a nested index",
    ).toEqual([wideLine("src/outer/inner", 26, 6)]);
  });
});

describe("structure check: a listed index", () => {
  it("fails a push that grows a listed index, or leaves its count stale or the entry unneeded", () => {
    const listedAt = (count: number): Known => ({
      ...NOTHING_LISTED,
      wideIndexes: { "src/lib": count },
    });
    const grown = (real: number, listed: number): string =>
      `src/lib/index.ts exports ${real} runtime names and is listed at ${listed}; it may not grow. Split it, or raise its count in .structure-known.json in this change (ADR 0106 §4).`;
    const stale = (real: number, listed: number): string =>
      `src/lib is listed at ${listed} and now has ${real}: lower its count in .structure-known.json to ${real}.`;
    const unneeded =
      "src/lib is listed in .structure-known.json and is within its limit or gone: remove it.";
    const cases: [string, WideIndex | undefined, number, string[]][] = [
      ["99 names, listed 98", { values: 99, components: 6 }, 98, [grown(99, 98)]],
      ["98 names, listed 98", { values: 98, components: 6 }, 98, []],
      ["60 names, listed 98", { values: 60, components: 6 }, 98, [stale(60, 98)]],
      ["25 names, listed 98", { values: 25, components: 6 }, 98, [unneeded]],
      ["99 names, 5 components, listed 98", { values: 99, components: 5 }, 98, [unneeded]],
      ["component removed, listed 98", undefined, 98, [unneeded]],
      ["60 names after a split, listed 60", { values: 60, components: 6 }, 60, []],
    ];
    for (const [label, spec, listed, expected] of cases) {
      const sources =
        spec === undefined ? { "src/other/index.ts": "export {};\n" } : wideIndexSources(spec);
      expect(structureFailures(graphOf(sources), listedAt(listed)), label).toEqual(expected);
    }
  });
});

type BusyModule = {
  module?: string;
  imports: number;
  typeOnly?: number;
  fromTest?: number;
};

const busyModuleSources = (spec: BusyModule): Record<string, string> => {
  const module = spec.module ?? "mod";
  const sources: Record<string, string> = {};
  for (let index = 1; index <= spec.imports; index += 1) {
    sources[`src/m${index}/index.ts`] = `export const x = 1;\nexport interface X {}\n`;
  }
  const fromTest = spec.fromTest ?? 0;
  const typeOnly = spec.typeOnly ?? 0;
  const lines = names(spec.imports, "m").map((target, index) =>
    index < typeOnly
      ? `import type { X } from "../${target}/index.js";`
      : `import { x } from "../${target}/index.js";`,
  );
  sources[`src/${module}/a.ts`] = `${lines.slice(0, spec.imports - fromTest).join("\n")}\n`;
  sources[`src/${module}/a.test.ts`] = `${lines.slice(spec.imports - fromTest).join("\n")}\n`;
  return sources;
};

const busyLine = (module: string, count: number): string =>
  `${module} imports ${count} modules at run time (${names(count, "m").sort().join(", ")}); a module that is not a host may import at most 6 (ADR 0106 §2).`;

describe("structure check: a busy module", () => {
  it("fails a push that makes a module other than a host import more than 6 modules at run time", () => {
    const listedAt = (module: string, count: number): Known => ({
      ...NOTHING_LISTED,
      busyModules: { [module]: count },
    });
    const grown = (count: number, listed: number): string =>
      `src/mod imports ${count} modules at run time and is listed at ${listed}; it may not grow. Remove an import, or raise its count in .structure-known.json in this change (ADR 0106 §4).`;
    const cases: [string, BusyModule, Known, string[]][] = [
      ["7 modules", { imports: 7 }, NOTHING_LISTED, [busyLine("src/mod", 7)]],
      ["6 modules", { imports: 6 }, NOTHING_LISTED, []],
      ["7 modules, one by import type", { imports: 7, typeOnly: 1 }, NOTHING_LISTED, []],
      ["7 modules, one from a test file", { imports: 7, fromTest: 1 }, NOTHING_LISTED, []],
      ["daemon with 21", { module: "daemon", imports: 21 }, NOTHING_LISTED, []],
      ["cli with 21", { module: "cli", imports: 21 }, NOTHING_LISTED, []],
      ["10 modules, listed 9", { imports: 10 }, listedAt("src/mod", 9), [grown(10, 9)]],
      ["9 modules, listed 9", { imports: 9 }, listedAt("src/mod", 9), []],
      [
        "8 modules, listed 9",
        { imports: 8 },
        listedAt("src/mod", 9),
        ["src/mod is listed at 9 and now has 8: lower its count in .structure-known.json to 8."],
      ],
      [
        "6 modules, listed 9",
        { imports: 6 },
        listedAt("src/mod", 9),
        ["src/mod is listed in .structure-known.json and is within its limit or gone: remove it."],
      ],
      [
        "module removed, listed 9",
        { module: "other", imports: 1 },
        listedAt("src/mod", 9),
        ["src/mod is listed in .structure-known.json and is within its limit or gone: remove it."],
      ],
    ];
    for (const [label, spec, known, expected] of cases) {
      const graph = graphOf(busyModuleSources(spec));
      expect(structureFailures(graph, recordingReach(graph, known)), label).toEqual(expected);
    }
  });
});

type LoadsSpec = {
  importers: number;
  /** why: the import line `src/lib/index.ts` holds, relative to `src/lib/`. */
  libImports: string;
  extra?: Record<string, string>;
};

// why: a component `src/lib` that `importers` other components import, whose index holds
// `libImports`, beside a component `src/feat` it may load.
const loadsSources = (spec: LoadsSpec): Record<string, string> => {
  const sources: Record<string, string> = {
    "src/lib/index.ts": `${spec.libImports}\nexport const v1 = 1;\n`,
    "src/feat/index.ts": "export const f = 1;\nexport interface F {}\n",
    ...spec.extra,
  };
  for (let index = 1; index <= spec.importers; index += 1) {
    sources[`src/user${index}/index.ts`] =
      `import { v1 } from "../lib/index.js";\nexport const u = v1;\n`;
  }
  return sources;
};

const FEAT = `import { f } from "../feat/index.js";\nf;`;

const loadsLine = (units: string): string =>
  `src/lib/index.ts, which 2 components import, now loads ${units} at run time, which indexLoads does not list for it. Cut the import that brings it in, or add it to src/lib's list in .structure-known.json in this change (ADR 0111 §2).`;

describe("structure check: what a shared index loads", () => {
  it("fails a push that makes an index more than one component imports load a component not listed for it, or leaves a listed one it no longer loads", () => {
    const listing = (...units: string[]): Known => ({
      ...NOTHING_LISTED,
      indexLoads: { "src/lib": units },
    });
    const noLongerShared =
      "src/lib is listed in indexLoads in .structure-known.json and is no longer imported by more than one component, or gone: remove it.";
    const cases: [string, LoadsSpec, Known, string[]][] = [
      [
        "2 importers, loads feat, listed",
        { importers: 2, libImports: FEAT },
        listing("src/feat"),
        [],
      ],
      [
        "2 importers, loads feat, not listed",
        { importers: 2, libImports: FEAT },
        NOTHING_LISTED,
        [loadsLine("src/feat")],
      ],
      [
        "2 importers, loads feat and a directory with no index, listed neither",
        {
          importers: 2,
          libImports: `${FEAT}\nimport { d } from "../host/wire.js";\nd;`,
          extra: { "src/host/wire.ts": "export const d = 1;\n" },
        },
        NOTHING_LISTED,
        [loadsLine("src/feat, src/host")],
      ],
      [
        "2 importers, loads feat through a component of its own",
        {
          importers: 2,
          libImports: `import { m } from "../mid/index.js";\nm;`,
          extra: {
            "src/mid/index.ts": `import { f } from "../feat/index.js";\nexport const m = f;\n`,
          },
        },
        listing("src/mid"),
        [loadsLine("src/feat")],
      ],
      [
        "2 importers, loads feat for a type only",
        {
          importers: 2,
          libImports: `import type { F } from "../feat/index.js";\nexport type G = F;`,
        },
        NOTHING_LISTED,
        [],
      ],
      [
        "2 importers, loads a component nested in it",
        {
          importers: 2,
          libImports: `import { n } from "./inner/index.js";\nn;`,
          extra: { "src/lib/inner/index.ts": "export const n = 1;\n" },
        },
        NOTHING_LISTED,
        [],
      ],
      [
        "2 importers, loads a file of a directory with no index",
        {
          importers: 2,
          libImports: `import { d } from "../host/wire.js";\nd;`,
          extra: { "src/host/wire.ts": "export const d = 1;\n" },
        },
        NOTHING_LISTED,
        [loadsLine("src/host")],
      ],
      [
        "1 importer, loads feat, not listed",
        { importers: 1, libImports: FEAT },
        NOTHING_LISTED,
        [],
      ],
      [
        "1 importer and a test file, loads feat, not listed",
        {
          importers: 1,
          libImports: FEAT,
          extra: { "src/checks/a.test.ts": `import { v1 } from "../lib/index.js";\nv1;\n` },
        },
        NOTHING_LISTED,
        [],
      ],
      [
        "2 importers, loads nothing, listed feat",
        { importers: 2, libImports: "" },
        listing("src/feat"),
        [
          "src/lib/index.ts no longer loads src/feat: remove it from src/lib's list in indexLoads in .structure-known.json.",
        ],
      ],
      [
        "1 importer, loads feat, listed",
        { importers: 1, libImports: FEAT },
        listing("src/feat"),
        [noLongerShared],
      ],
    ];
    for (const [label, spec, known, expected] of cases) {
      const graph = graphOf(loadsSources(spec));
      expect(structureFailures(graph, recordingReach(graph, known)), label).toEqual(expected);
    }
  });
});

const isUnitTest = (path: string): boolean =>
  path.endsWith(".test.ts") && !path.endsWith(".timing.test.ts");

/** why: one code file, and `reaching` of 1,000 test files import it, so the figure is `reaching / 10`. */
const reachSources = (reaching: number): Record<string, string> => {
  const sources: Record<string, string> = { "src/lib/c.ts": "export const c = 1;\n" };
  for (let index = 0; index < 1000; index += 1) {
    sources[`src/checks/t${index}.test.ts`] =
      index < reaching ? `import { c } from "../lib/c.js";\nc;\n` : "export {};\n";
  }
  return sources;
};

describe("structure check: the share of tests a change reruns", () => {
  it("fails a push that moves the reach figure more than a fifth of a point from the recorded one, or leaves a file the reader cannot read", () => {
    const handSources: Record<string, string> = {
      "src/lib/c1.ts": "export const c1 = 1;\n",
      "src/lib/c2.ts": `import { c1 } from "./c1.js";\nexport const c2 = c1;\n`,
      "src/lib/c3.ts": `export * from "./c2.js";\n`,
      "src/lib/c4.ts": "export const c4 = 1;\n",
      "src/lib/t1.test.ts": `import { c2 } from "./c2.js";\nc2;\n`,
      "src/lib/t2.test.ts": `import { c2 } from "./c3.js";\nc2;\n`,
      "src/lib/t3.test.ts": `import type { c1 } from "./c1.js";\nimport { c4 } from "./c4.js";\nc4;\n`,
      "src/lib/t4.test.ts": [
        `import "../test-support/helper.js";`,
        `import "./testing.js";`,
        `import "./test-rig.js";`,
        `import "../../ui/src/test/harness.js";`,
      ].join("\n"),
      "src/lib/c1.timing.test.ts": `import "./c1.js";\nimport "./c4.js";\n`,
      "src/test-support/helper.ts": `import "../lib/c1.js";\n`,
      "src/lib/testing.ts": "export {};\n",
      "src/lib/test-rig.ts": "export {};\n",
      "ui/src/test/harness.ts": "export {};\n",
    };
    const hand = readRuntimeGraph(Object.keys(handSources), (file) => handSources[file] ?? "", {
      isTestFile: isUnitTest,
    });
    expect(reachPercent(hand)).toBe(43.75);

    const reachLine = (shown: string, recorded: string, direction: "rise" | "fall"): string =>
      direction === "rise"
        ? `a change to one code file reruns ${shown}% of the test files on average; ${recorded}% is recorded and it may rise by at most 0.2. Lower it, or raise reachPercent in .structure-known.json in this change (ADR 0111 §1).`
        : `a change to one code file reruns ${shown}% of the test files on average, more than 0.2 under the recorded ${recorded}%: set reachPercent in .structure-known.json to ${shown}.`;
    const cases: [number, number, string[]][] = [
      [226, 22.4, []],
      [227, 22.4, [reachLine("22.70", "22.40", "rise")]],
      [222, 22.4, []],
      [221, 22.4, [reachLine("22.10", "22.40", "fall")]],
      // why: the slack is counted in hundredths, so a move of 0.21 fails where 0.20 passes.
      [226, 22.39, [reachLine("22.60", "22.39", "rise")]],
      [226, 22.8, []],
      [226, 22.81, [reachLine("22.60", "22.81", "fall")]],
    ];
    for (const [reaching, recorded, expected] of cases) {
      const sources = reachSources(reaching);
      const graph = readRuntimeGraph(Object.keys(sources), (file) => sources[file] ?? "", {
        isTestFile: isUnitTest,
      });
      const known = { ...NOTHING_LISTED, reachPercent: recorded };
      expect(structureFailures(graph, known), `${reaching / 10} against ${recorded}`).toEqual(
        expected,
      );
    }

    const none = graphOf({ "src/lib/c.ts": "export const c = 1;\n" });
    expect(reachPercent(none), "no test file").toBe(0);
    expect(reachPercent(graphOf({ "src/a.test.ts": "export {};\n" })), "no code file").toBe(0);

    const broken = graphOf({
      "src/lib/a.ts": `import { v } from "./gone.js";\n`,
      "src/lib/b.ts": "export const = ;\n",
    });
    expect(
      structureFailures(broken, recordingReach(broken, NOTHING_LISTED)),
      "unreadable files",
    ).toEqual([
      `src/lib/a.ts imports "./gone.js", which names no file.`,
      `src/lib/b.ts does not parse: Variable declaration expected.`,
    ]);
  });
});

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

type TestProject = {
  test: { name: string; include?: string[]; exclude?: string[]; projects?: TestProject[] };
};

const importConfig = async (
  file: string,
): Promise<{ test: { projects: (TestProject | string)[] } }> =>
  (
    (await import(pathToFileURL(join(REPO_ROOT, file)).href)) as {
      default: { test: { projects: (TestProject | string)[] } };
    }
  ).default;

/** why: the two projects that run tests a change reruns, read from the config at run time: the test
 * cannot import it statically (`tsconfig.json` roots at `src/`), and a copy would drift. The `unit`
 * project is a config file of its own whose groups hold the globs (#2157). */
const loadTestFilePredicate = async (): Promise<(path: string) => boolean> => {
  const named = await Promise.all(
    (await importConfig("vitest.config.ts")).test.projects.map(async (project) =>
      typeof project === "string"
        ? ((await importConfig(project)) as unknown as TestProject)
        : project,
    ),
  );
  const groups = named
    .filter(({ test }) => ["unit", "ui-dom"].includes(test.name))
    .flatMap(({ test }) =>
      (test.projects ?? [{ test }]).map((group) => ({
        include: group.test.include ?? [],
        exclude: [...(test.exclude ?? []), ...(group.test.exclude ?? [])],
      })),
    );
  return (path) =>
    groups.some(
      ({ include, exclude }) =>
        include.some((pattern) => matchesGlob(path, pattern)) &&
        !exclude.some((pattern) => matchesGlob(path, pattern)),
    );
};

const trackedCode = (): string[] =>
  execFileSync("git", ["ls-files", "-z", "src", "ui", "packages"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => /\.tsx?$/.test(path) && !path.endsWith(".d.ts"));

describe("the repository's structure", () => {
  it("lets a driver load the driver model from driver-api and not from core", async () => {
    const files = trackedCode();
    const graph = readRuntimeGraph(files, (file) => readFileSync(join(REPO_ROOT, file), "utf8"), {
      isTestFile: await loadTestFilePredicate(),
    });
    const driverCode = [...graph.files.values()].filter(
      ({ path, kind }) => path.startsWith("src/drivers/") && kind === "code",
    );
    const fromCore = driverCode.flatMap(({ path, edges }) =>
      edges
        .filter(({ to }) => to.startsWith("src/core/"))
        .flatMap(({ names }) => names)
        .map((name) => `${path} takes ${name} from core`),
    );
    const usesDriverApi = driverCode.some(({ edges }) =>
      edges.some(({ to }) => to === "src/driver-api/index.ts"),
    );

    expect(usesDriverApi).toBe(true);
    expect(fromCore).toEqual([]);
  });

  it("passes with .structure-known.json as committed, which lists exactly the components and modules over their limits", async () => {
    const known = JSON.parse(
      readFileSync(join(REPO_ROOT, ".structure-known.json"), "utf8"),
    ) as Known;
    const files = trackedCode();
    const graph = readRuntimeGraph(files, (file) => readFileSync(join(REPO_ROOT, file), "utf8"), {
      isTestFile: await loadTestFilePredicate(),
    });
    expect(structureFailures(graph, known)).toEqual([]);
  });
});

describe("the contract's families", () => {
  it("keeps the contract index listed at no more than 87 names and leaves no named console entry-file exception", async () => {
    const known = JSON.parse(
      readFileSync(join(REPO_ROOT, ".structure-known.json"), "utf8"),
    ) as Known;
    const cruiser = readFileSync(join(REPO_ROOT, ".dependency-cruiser.mjs"), "utf8");

    // why: the figure is ADR 0106's limit on the index itself, and `structureFailures` above holds it at the listed count.
    expect(known.wideIndexes["src/contract"]).toBeLessThanOrEqual(87);
    // why: the console once entered `version-order` and `inbox` by name (the cruiser's entry-file list named them); both are families now (ADR 0044 §3, #915), and no such name may return.
    expect(cruiser).not.toMatch(/version-order|inbox/);

    const files = trackedCode();
    const graph = readRuntimeGraph(files, (file) => readFileSync(join(REPO_ROOT, file), "utf8"), {
      isTestFile: await loadTestFilePredicate(),
    });
    // why: the console enters `grammar` and `inbox` through their family indexes, and a child component's own index is as open as its parent's (ADR 0018 §3): no console file (`ui/src/`, code as the cruiser's rules see them) reaches a deeper entry of `src/contract/` than a family's own index.
    const pastIndex = [...graph.files.entries()]
      .filter(([from, { kind }]) => from.startsWith("ui/src/") && kind === "code")
      .flatMap(([from, { edges }]) =>
        edges
          .map(({ to }) => to)
          .filter(
            (to) =>
              to.startsWith("src/contract/") &&
              to !== "src/contract/index.ts" &&
              !/^src\/contract\/[^/]+\/index\.ts$/.test(to),
          )
          .map((to) => `${from} enters ${to} past its family index`),
      )
      .sort();
    expect(pastIndex).toEqual([]);
  });
});

describe("core's children", () => {
  it("lets the classifier enter core and leasing errors through their errors children, and keeps those children", async () => {
    const files = trackedCode();
    const graph = readRuntimeGraph(files, (file) => readFileSync(join(REPO_ROOT, file), "utf8"), {
      isTestFile: await loadTestFilePredicate(),
    });
    const figures = new Map(indexFigures(graph).map((figure) => [figure.component, figure]));
    const children = ["domain", "config", "errors", "presence"].map((name) => `src/core/${name}`);
    const classifierEdges = graph.files.get("src/daemon/error-code.ts")?.edges ?? [];
    const enteredThrough = (module: string): string[] =>
      classifierEdges
        .filter(({ to }) => to.startsWith(`src/${module}/`))
        .map(({ to }) => to)
        .sort();

    expect(
      children.filter((child) => !figures.has(child)),
      "children that exist",
    ).toEqual([]);
    expect(figures.has("src/leasing/errors"), "leasing's errors child exists").toBe(true);
    expect(enteredThrough("core")).toEqual(["src/core/errors/index.ts"]);
    expect(enteredThrough("leasing")).toEqual(["src/leasing/errors/index.ts"]);
  });
});
