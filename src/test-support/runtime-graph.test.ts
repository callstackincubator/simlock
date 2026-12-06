import { describe, expect, it } from "vitest";

import { readRuntimeGraph } from "./runtime-graph.js";

const readSources = (sources: Record<string, string>) =>
  readRuntimeGraph(Object.keys(sources), (file) => sources[file] ?? "");

type Row = {
  label: string;
  source: string;
  from?: string;
  files?: string[];
  edges: [string, string[]][];
  failures?: string[];
};

const rows: Row[] = [
  { label: "a value import", source: `import { v } from "./x.js";`, edges: [["src/x.ts", ["v"]]] },
  {
    label: "a default and a namespace import",
    source: `import d from "./x.js";\nimport * as ns from "./y.js";`,
    files: ["src/x.ts", "src/y.ts"],
    edges: [
      ["src/x.ts", ["default"]],
      ["src/y.ts", ["*"]],
    ],
  },
  { label: "an import type", source: `import type { T } from "./x.js";`, edges: [] },
  {
    label: "an import with a type specifier and a value",
    source: `import { type A, b } from "./x.js";`,
    edges: [["src/x.ts", ["b"]]],
  },
  {
    label: "an import with a type specifier only",
    source: `import { type A } from "./x.js";`,
    edges: [],
  },
  {
    label: "an import for its effect",
    source: `import "./x.js";`,
    edges: [["src/x.ts", []]],
  },
  { label: "export *", source: `export * from "./x.js";`, edges: [["src/x.ts", ["*"]]] },
  {
    label: "export { a } from",
    source: `export { a } from "./x.js";`,
    edges: [["src/x.ts", ["a"]]],
  },
  {
    label: "export { a as b } from",
    source: `export { a as b } from "./x.js";`,
    edges: [["src/x.ts", ["a"]]],
  },
  { label: "export type { A } from", source: `export type { A } from "./x.js";`, edges: [] },
  { label: "export type * from", source: `export type * from "./x.js";`, edges: [] },
  {
    label: "export { type A, a } from",
    source: `export { type A, a } from "./x.js";`,
    edges: [["src/x.ts", ["a"]]],
  },
  {
    label: "an import()",
    source: `export const load = async () => (await import("./x.js")).v;`,
    edges: [["src/x.ts", []]],
  },
  {
    label: "a typeof import()",
    source: `export type Loaded = typeof import("./x.js");`,
    edges: [],
  },
  { label: "vi.mock alone", source: `vi.mock("./x.js");`, edges: [] },
  { label: "a package", source: `import { z } from "zod";\nimport "node:fs";`, edges: [] },
  {
    label: "./x.js for x.tsx",
    source: `import { v } from "./x.js";`,
    files: ["src/x.tsx"],
    edges: [["src/x.tsx", ["v"]]],
  },
  {
    label: "./x.jsx for x.tsx",
    source: `import { v } from "./x.jsx";`,
    files: ["src/x.tsx"],
    edges: [["src/x.tsx", ["v"]]],
  },
  {
    label: "./x for x.tsx",
    source: `import { v } from "./x";`,
    files: ["src/x.tsx"],
    edges: [["src/x.tsx", ["v"]]],
  },
  {
    label: "./x for x.ts, x.tsx and x/index.ts",
    source: `import { v } from "./x";`,
    files: ["src/x.tsx", "src/x.ts", "src/x/index.ts"],
    edges: [["src/x.ts", ["v"]]],
  },
  {
    label: "./dir for dir/index.ts",
    source: `import { v } from "./dir";`,
    files: ["src/dir/index.ts"],
    edges: [["src/dir/index.ts", ["v"]]],
  },
  {
    label: "./dir for dir/index.tsx",
    source: `import { v } from "./dir";`,
    files: ["src/dir/index.tsx"],
    edges: [["src/dir/index.tsx", ["v"]]],
  },
  {
    label: "../ from a nested file",
    source: `import { v } from "../x.js";`,
    from: "src/deep/a.ts",
    edges: [["src/x.ts", ["v"]]],
  },
  {
    label: "./x.css that exists",
    source: `import "./x.css";`,
    files: ["src/x.css"],
    edges: [],
  },
  {
    label: "./gone.js",
    source: `import { v } from "./gone.js";`,
    files: [],
    edges: [],
    failures: [`src/a.ts imports "./gone.js", which names no file.`],
  },
  {
    label: "a syntax error",
    source: `export const = ;`,
    files: [],
    edges: [],
    failures: [`src/a.ts does not parse: Variable declaration expected.`],
  },
];

describe("readRuntimeGraph", () => {
  it("follows the edges a test run follows and resolves a relative specifier as both compilers do", () => {
    for (const row of rows) {
      const from = row.from ?? "src/a.ts";
      const sources: Record<string, string> = { [from]: row.source };
      for (const file of row.files ?? ["src/x.ts"]) sources[file] = "";
      const graph = readSources(sources);
      const edges = (graph.files.get(from)?.edges ?? []).map(({ to, names }) => [to, names]);
      expect(edges, row.label).toEqual(row.edges);
      expect(graph.failures, row.label).toEqual(row.failures ?? []);
    }
  });
});
