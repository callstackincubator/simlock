import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  importsOf,
  isUnder,
  sourceFilesRecursive,
  srcDir,
  stripComments,
} from "../test-support/imports.js";

const dispatchDir = join(srcDir, "dispatch");

/**
 * why: What the gateway, the daemon, core, drivers and the contract may import is enforced by
 * `pnpm lint` (`.oxlintrc.json`, ADR 0018 §4), one file's imports at a time. What stays here
 * follows imports further than lint can.
 */
describe("the dispatch kernel the gateway imports", () => {
  it("is itself free of core", () => {
    for (const { normalized } of importsOf([join(dispatchDir, "dispatch.ts")])) {
      expect(isUnder(normalized, "core")).toBe(false);
      expect(isUnder(normalized, "drivers")).toBe(false);
      expect(isUnder(normalized, "http")).toBe(false);
    }
  });
});

describe("the relay is the bus's only republisher", () => {
  it("only the gateway's worker link calls republish", () => {
    const callers = sourceFilesRecursive(srcDir)
      // why: `relative` joins with `\` on Windows, and this list is compared with `/` paths.
      .map((file) => ({ file, name: relative(srcDir, file).replaceAll("\\", "/") }))
      .filter(({ name }) => !/(^|\/)(testing|test-[^/]+)\.ts$/.test(name))
      .filter(({ file }) => /\.republish\s*[<(]/.test(stripComments(readFileSync(file, "utf8"))))
      .map(({ name }) => name);

    expect(callers).toEqual(["gateway/worker-link.ts"]);
  });
});
