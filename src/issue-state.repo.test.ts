import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { STATE_LABEL } from "../.agents/scripts/inbox.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "issue-state.yml"), "utf8");
const LABELS = JSON.parse(readFileSync(join(ROOT, ".github", "labels.json"), "utf8")) as readonly {
  readonly name: string;
}[];

const kinds = (pattern: string) => /\((.+)\)/.exec(pattern)?.[1]?.split("|").sort();

describe("issue-state.yml STATE_LABEL", () => {
  it("names every kind inbox.mjs reads as a state label, so each keeps one state label an issue", () => {
    const workflow = /^ {2}STATE_LABEL: "(.+)"$/m.exec(WORKFLOW)?.[1] ?? "";

    expect(kinds(workflow)).toEqual(kinds((STATE_LABEL as RegExp).source));
  });

  it("names the kind of every <kind>:<state> label the repository defines but os:", () => {
    const defined = new Set(
      LABELS.filter((l) => l.name.includes(":")).map((l) => l.name.split(":")[0]),
    );
    defined.delete("os");

    expect([...defined].sort()).toEqual(kinds((STATE_LABEL as RegExp).source));
  });
});

describe("issue-state.yml on edits to a ready task", () => {
  it.each(["Journey", "Technical spec"])(
    "keeps a filled %s and demotes an empty one",
    async (name) => {
      const script = WORKFLOW.split("\n  task-ready:")[1]
        ?.split("\n  task-ready-lint:")[0]
        ?.split("script: |")[1];
      const edit = new Function(
        "context",
        "github",
        "core",
        `return (async () => { ${script} })()`,
      );
      const labels: string[] = [];
      const issues = {
        addLabels: (data: { labels: string[] }) => labels.push(...data.labels),
        removeLabel: () => {},
        createComment: () => {},
      };
      for (const example of ["Release A while B waits.", "<!-- pending -->"]) {
        const writes = name === "Journey" ? "\n### Modules touched\n- `src/core/file.ts`" : "";
        const body = `## ${name}\n${example}${writes}\n## Done when\n- B gets a lease.`;
        const issue = { number: 7, labels: [{ name: "task:ready" }], body };
        await edit({ payload: { issue } }, { rest: { issues } }, { info: () => {} });
        expect(labels).toEqual(example.startsWith("<") ? ["task:draft"] : []);
      }
    },
  );
});
