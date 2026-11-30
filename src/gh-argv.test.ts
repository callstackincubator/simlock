import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "gh-argv.mjs",
);
const { ghArgs, isBuiltIn } = (await import(SCRIPT)) as {
  ghArgs: (argv: string[]) => {
    group?: string;
    verb?: string;
    positionals: string[];
    flags: { name: string; value?: string }[];
  };
  isBuiltIn: (group: string) => boolean;
};

// why: the shim's body and label rules read gh's arguments only through this reader, so each way
// gh takes a flag is a case (review of PR #1950, lens check at e4119220c, R4).
describe("gh-argv.mjs", () => {
  it.each([
    [
      ["-R", "o/r", "issue", "edit", "5", "--remove-label", "fast-track"],
      {
        group: "issue",
        verb: "edit",
        positionals: ["5"],
        flags: [
          { name: "--repo", value: "o/r" },
          { name: "--remove-label", value: "fast-track" },
        ],
      },
    ],
    [
      ["--repo=o/r", "pr", "comment", "9", "-bDone."],
      {
        group: "pr",
        verb: "comment",
        positionals: ["9"],
        flags: [
          { name: "--repo", value: "o/r" },
          { name: "--body", value: "Done." },
        ],
      },
    ],
    [
      ["--hostname", "h", "api", "-iXDELETE", "repos/o/r/labels/x"],
      {
        group: "api",
        positionals: ["repos/o/r/labels/x"],
        flags: [
          { name: "--hostname", value: "h" },
          { name: "-i", value: undefined },
          { name: "--method", value: "DELETE" },
        ],
      },
    ],
    [
      ["api", "-if", "body=x", "repos/o/r/issues/9/comments"],
      {
        group: "api",
        positionals: ["repos/o/r/issues/9/comments"],
        flags: [
          { name: "-i", value: undefined },
          { name: "--raw-field", value: "body=x" },
        ],
      },
    ],
    [
      ["api", "-fbody=x", "-X=PATCH", "--input=p.json", "--field=labels[]=a", "repos/o/r/issues/5"],
      {
        group: "api",
        positionals: ["repos/o/r/issues/5"],
        flags: [
          { name: "--raw-field", value: "body=x" },
          { name: "--method", value: "PATCH" },
          { name: "--input", value: "p.json" },
          { name: "--field", value: "labels[]=a" },
        ],
      },
    ],
    [
      ["issue", "close", "5", "-c", "Done."],
      {
        group: "issue",
        verb: "close",
        positionals: ["5"],
        flags: [{ name: "--comment", value: "Done." }],
      },
    ],
    [
      ["pr", "review", "9", "-c", "-b", "x"],
      {
        group: "pr",
        verb: "review",
        positionals: ["9"],
        flags: [
          { name: "-c", value: undefined },
          { name: "--body", value: "x" },
        ],
      },
    ],
    [
      ["issue", "comment", "9", "--body-file", "-", "--", "--body"],
      {
        group: "issue",
        verb: "comment",
        positionals: ["9", "--body"],
        flags: [{ name: "--body-file", value: "-" }],
      },
    ],
  ])("reads %j as gh does", (argv, read) => {
    expect(ghArgs(argv)).toEqual(read);
  });

  it("knows gh's own commands from an alias or an extension", () => {
    expect(["issue", "pr", "api", "label", "alias", "run"].every(isBuiltIn)).toBe(true);
    expect(["co", "stack", "fix-labels"].some(isBuiltIn)).toBe(false);
  });
});
