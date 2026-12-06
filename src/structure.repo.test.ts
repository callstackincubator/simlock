import { describe, expect, it } from "vitest";

import {
  type IndexFigure,
  type RuntimeGraph,
  indexFigures,
  readRuntimeGraph,
} from "./test-support/runtime-graph.js";

type Known = {
  reachPercent: number;
  wideIndexes: Record<string, number>;
  busyModules: Record<string, number>;
};

const MAX_NAMES = 25;
const MAX_IMPORTERS = 5;

const isOverLimit = ({ names, importers }: IndexFigure): boolean =>
  names > MAX_NAMES && importers > MAX_IMPORTERS;

const wideFailures = (graph: RuntimeGraph, listed: Record<string, number>): string[] => {
  const figures = indexFigures(graph);
  const found = figures.filter(isOverLimit).flatMap(({ component, names, importers }) => {
    const listedAt = listed[component];
    if (listedAt === undefined) {
      return [
        `${component}/index.ts exports ${names} runtime names and ${importers} components import it; at most ${MAX_NAMES}. Split the component (ADR 0106 §1).`,
      ];
    }
    if (names > listedAt) {
      return [
        `${component}/index.ts exports ${names} runtime names and is listed at ${listedAt}; it may not grow. Split it, or raise its count in .structure-known.json in this change (ADR 0106 §4).`,
      ];
    }
    return names < listedAt ? [staleLine(component, listedAt, names)] : [];
  });
  const overLimit = new Set(figures.filter(isOverLimit).map(({ component }) => component));
  const unneeded = Object.keys(listed)
    .filter((component) => !overLimit.has(component))
    .map(unneededLine);
  return [...found, ...unneeded];
};

const staleLine = (path: string, listed: number, now: number): string =>
  `${path} is listed at ${listed} and now has ${now}: lower its count in .structure-known.json to ${now}.`;

const unneededLine = (path: string): string =>
  `${path} is listed in .structure-known.json and is within its limit or gone: remove it.`;

const structureFailures = (graph: RuntimeGraph, known: Known): string[] =>
  wideFailures(graph, known.wideIndexes);

const NOTHING_LISTED: Known = { reachPercent: 0, wideIndexes: {}, busyModules: {} };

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
      const failures = structureFailures(graphOf(wideIndexSources(spec)), NOTHING_LISTED);
      expect(failures, label).toEqual(expected);
    }

    const nested = {
      ...wideIndexSources({ values: 26, components: 6, dir: "src/outer/inner" }),
      "src/outer/index.ts": `export const o1 = 1;\n`,
    };
    expect(structureFailures(graphOf(nested), NOTHING_LISTED), "a nested index").toEqual([
      wideLine("src/outer/inner", 26, 6),
    ]);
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
