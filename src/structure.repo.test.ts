import { describe, expect, it } from "vitest";

import { type RuntimeGraph, indexFigures, readRuntimeGraph } from "./test-support/runtime-graph.js";

type Known = {
  reachPercent: number;
  wideIndexes: Record<string, number>;
  busyModules: Record<string, number>;
};

const MAX_NAMES = 25;
const MAX_IMPORTERS = 5;

const structureFailures = (graph: RuntimeGraph, _known: Known): string[] =>
  indexFigures(graph)
    .filter(({ names, importers }) => names > MAX_NAMES && importers > MAX_IMPORTERS)
    .map(
      ({ component, names, importers }) =>
        `${component}/index.ts exports ${names} runtime names and ${importers} components import it; at most ${MAX_NAMES}. Split the component (ADR 0106 §1).`,
    );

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
