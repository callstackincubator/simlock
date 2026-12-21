import { describe, expect, it } from "vitest";

import { FOOTER, SHA, TASK, lint, lintTask, swap, write } from "./test-spec-lint.js";

const LINES =
  "- B1: an operator's config is read: a number or an object accepted, a bad value refused.\n- B2: an operator sees the path of a config that does not parse.";

const tests = (n: number) =>
  Array.from({ length: n }, (_, i) => `- An operator's config is read, case ${i}.`).join("\n");

describe("spec-lint.mjs on a task", () => {
  it("a planned journey needs a settled example, including when open questions precede the footer", () => {
    const feature = (open: string) =>
      lint([
        "50",
        "--feature",
        "--world",
        write("world.json", JSON.stringify({ 50: { labels: ["feature:planned"], subIssues: [] } })),
        "--body-file",
        write(
          "feature.md",
          `Request: none
## Journey
Release the only slot while B waits.
## Out of scope
Other platforms
## Completion conditions
- B receives a usable lease.
## Decisions
none
## Open questions
${open}

${FOOTER}`,
        ),
      ]);
    expect(feature("none").status).toBe(0);
    expect(feature("Which worker?").status).toBe(1);
  });
  it("accepts a worked journey without design rows but still rejects missing proof or an incorrect parent", () => {
    const example = `Part of #50.
## Scope
Return capacity on release.
## Journey
Start with one slot. Release A while B waits.
## Depends on
none
## Done when
- B receives a usable lease and the queue is empty.
${FOOTER}`;
    expect(lintTask(example).status).toBe(0);
    const dependency = (line: string) => lintTask(example.replace("none", line));
    expect(dependency("- #51 because: exposes the queue").status).toBe(0);
    expect(dependency("Wait for #51").status).toBe(1);
    expect(dependency("- #51 because: exposes the queue\n- after #52").status).toBe(1);
    const empty = example.replace(/Start with one slot.+/, "### Modules touched\n- `src/a.ts`");
    expect(lintTask(empty).lines).toContain("B 100 Journey: give one nonempty ## Journey");
    expect(lintTask(example.replace(/- B receives.+/, "")).status).toBe(1);
    expect(lintTask(example.replace("#50", "#51")).status).toBe(1);
  });
  it("passes a body that meets every structural rule, with no line printed but the count", () => {
    expect(lintTask(TASK)).toEqual({ status: 0, lines: ["spec-lint: 0 blocking, 0 notes"] });
  });

  it("takes an optional Retired words section between Rules in play and Tests, and only there", () => {
    const section = "### Retired words\n\n- `wiped`: a virtual device is deleted instead\n\n";
    const before = swap("### Tests\n", `${section}### Tests\n`);
    const after = swap("## Done when\n", `${section}## Done when\n`);

    expect(lintTask(before(TASK))).toEqual({
      status: 0,
      lines: ["spec-lint: 0 blocking, 0 notes"],
    });
    expect(lintTask(after(TASK)).lines).toContain(
      "B 100 Technical spec: `### Tests` is out of template order; move it",
    );
  });

  it.each([
    [
      "a missing section",
      swap("## Out of scope\n\n", ""),
      "B 100 body: `## Out of scope` is missing; add it",
    ],
    [
      "sections out of order",
      (body: string) =>
        body
          .replace("### Facts", "### Swap")
          .replace("### Modules touched", "### Facts")
          .replace("### Swap", "### Modules touched"),
      "B 100 Technical spec: `### Modules touched` is out of template order; move it",
    ],
    [
      "a `#NNN` placeholder",
      swap("## Depends on\n", "## Depends on\n\n- #NNN\n"),
      "B 100 body: `#NNN` placeholder; name the issue",
    ],
    [
      "a `- ...` bullet",
      swap("## Out of scope\n", "## Out of scope\n\n- ...\n"),
      "B 100 body: a `- ...` placeholder bullet; fill it in or delete it",
    ],
    [
      "a row of `...` cells",
      swap("| F1 |", "| ... | ... | ... |\n| F1 |"),
      "B 100 body: a table row of `...` cells; fill it in or delete it",
    ],
    [
      "a template comment",
      swap(
        "## Out of scope\n",
        "## Out of scope\n\n<!-- The skeleton fills the task of each row this task uses. Another\nline: `#<n> because: <symbol or file>`. -->\n",
      ),
      'B 100 body: template comment "The skeleton fills the task of each row …" is still there; delete it',
    ],
    [
      "no footer",
      swap(FOOTER, "Thanks."),
      "B 100 body: the last line is not `*Written by an agent.*`",
    ],
    [
      "no Part of line",
      swap("Part of #50.", "Belongs to #50."),
      "B 100 body: the first line is not `Part of #<feature>.`",
    ],
    [
      "a Part of that is not the GitHub parent",
      swap("Part of #50.", "Part of #51."),
      "B 100 body: `Part of #51` but GitHub's parent is #50; make them agree",
    ],
    [
      "no commit line",
      swap(`Commit ${SHA.slice(0, 9)}.`, ""),
      "B 100 Facts: no `Commit <sha>.` line, so no path:line can be checked; add the commit read",
    ],
    [
      "a commit this clone lacks",
      swap(`Commit ${SHA.slice(0, 9)}.`, "Commit 0000000000."),
      "B 100 Facts: commit 0000000000 is not in this clone; fetch it, or cite one that is",
    ],
    [
      "an empty Source",
      swap("| `package.json:2`; `node_modules/zod/package.json:9999` |", "|  |"),
      "B 100 Facts: F2 has no Source; cite the line or command it was read from",
    ],
    [
      "a Source that is memory",
      swap("| `package.json:2`; `node_modules/zod/package.json:9999` |", "| memory |"),
      'B 100 Facts: F2\'s Source is "memory", which is no source; cite the line read',
    ],
    [
      "a Source that is a file under /tmp",
      swap("| `package.json:2`; `node_modules/zod/package.json:9999` |", "| /tmp/out.txt |"),
      "B 100 Facts: F2 cites `/tmp/out.txt`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "a Source that is a run whose output sits under /private/tmp",
      swap(
        "| `package.json:2`; `node_modules/zod/package.json:9999` |",
        "| ran: `docker info` (exit 1, /private/tmp/facts7.log) |",
      ),
      "B 100 Facts: F2 cites `/private/tmp/facts7.log`: evidence nobody else can open; quote the output line in the row (`ran: <command> → <the line it printed>`) or commit the recording under `src/drivers/recordings/`",
    ],
    [
      "a fact about code read from docs only",
      swap("`src/core/config/config.ts:1-2`, `:3` |", "`docs/internal/ARCHITECTURE.md:1` |"),
      "N 100 Facts: F1 names code but cites only docs; cite the code line",
    ],
    [
      "a repeated F number",
      swap("| F2 |", "| F1 |"),
      "B 100 Facts: F1 is used twice; renumber one",
    ],
    [
      "an F number that comes after a higher one",
      swap("| F1 |", "| F3 |"),
      "N 100 Facts: F2 comes after F3",
    ],
    [
      "a line past the end of its file",
      swap("`package.json:2`", "`package.json:99999`"),
      `B 100 Facts: \`package.json:99999\` is past the end of package.json (`,
    ],
    [
      "a continuation past the end",
      swap("`:3`", "`:99999`"),
      "B 100 Facts: `src/core/config/config.ts:99999` is past the end of src/core/config/config.ts (",
    ],
    [
      "a path this repo lacks, in Modules touched",
      swap("from `core/config/config.ts:1`", "from `dist/src/cli.js:12`"),
      `B 100 Modules touched: \`dist/src/cli.js:12\` is no file at ${SHA.slice(0, 9)}; fix the path, or cite another tool as \`node_modules/<pkg>/...\` or \`v<version>:<path>\``,
    ],
    [
      "an ambiguous file name, in Rules in play",
      swap("is read once.", "is read once (`index.ts:1`)."),
      "N 100 Rules in play: `index.ts:1` matches ",
    ],
    [
      "Modules touched with no searches",
      swap("Searches: `loadConfig` (2 hits).\n\n- `src/core", "- `src/core"),
      "B 100 Modules touched: no `Searches:` line; name the searches that found the list",
    ],
    [
      "more than 20 modules",
      swap(
        "- `src/core/config/config.ts`, from",
        `${Array.from({ length: 21 }, (_, i) => `- \`src/m${i}/x.ts\``).join("\n")}\n- \`src/core/config/config.ts\`, from`,
      ),
      "B 100 Modules touched: 22 modules; split the task, or say under Scope why it cannot split",
    ],
    [
      "Tests with no seam line",
      swap("Seam: `loadConfig`, modelled on `src/diff-kind.test.ts`.\n\n", ""),
      "B 100 Tests: no seam line before the bullets; name the seam and a test file to model on",
    ],
    [
      "a seam line naming a test file that does not exist",
      swap("`src/diff-kind.test.ts`", "`src/no-such.test.ts`"),
      "B 100 Tests: the seam line names no test file that exists; name one to model the tests on",
    ],
    [
      "a hardware line with no slow-lane test",
      swap("- `pnpm test:changed` passes.", "- On a Mac with an iOS runtime: the simulator boots."),
      'B 100 Done when: "On a Mac with an iOS runtime: the simulator boots." needs the slow lane but names no `e2e/slow-*.test.ts`; name it',
    ],
    [
      "a hardware line naming a test that does not exist",
      swap(
        "- `pnpm test:changed` passes.",
        "- In the slow lane, `e2e/slow-nothing.test.ts` passes.",
      ),
      'B 100 Done when: "In the slow lane, `e2e/slow-nothing.test.ts` passes." names a slow-lane test that does not exist and Modules touched does not add; fix the name',
    ],
  ])("reports %s", (_name, mutate, expected) => {
    const result = lintTask(mutate(TASK));

    expect(result.lines.some((line) => line.startsWith(expected))).toBe(true);
    expect(result.status).toBe(expected.startsWith("B") ? 1 : 0);
  });

  it("notes more than 10 Tests lines and blocks more than 30", () => {
    expect(lintTask(TASK.replace(LINES, tests(11)), null)).toEqual({
      status: 0,
      lines: ["N 100 Tests: 11 lines, over about 10", "spec-lint: 0 blocking, 1 notes"],
    });
    expect(lintTask(TASK.replace(LINES, tests(31)), null)).toEqual({
      status: 1,
      lines: [
        "B 100 Tests: 31 lines; split the task, or say under Scope why it cannot split",
        "spec-lint: 1 blocking, 0 notes",
      ],
    });
  });

  it("passes the size rules when Scope says why the task cannot split, and an existing slow-lane test or one Modules touched adds", () => {
    const body = TASK.replace(
      "An operator's config file is read.",
      "An operator's config file is read. One task, not two: the halves share one decision.",
    )
      .replace(LINES, tests(31))
      .replace(
        "- `pnpm test:changed` passes.",
        "- On a Mac with an iOS runtime: `e2e/slow-agent-device.test.ts` passes.\n- In the slow lane, `e2e/slow-new.test.ts` passes.",
      )
      .replace(
        "- `src/core/config/config.ts`, from",
        "- `e2e/slow-new.test.ts` (new).\n- `src/core/config/config.ts`, from",
      );

    expect(lintTask(body, null)).toEqual({ status: 0, lines: ["spec-lint: 0 blocking, 0 notes"] });
  });

  it("checks a draft with no number yet, without a parent to compare", () => {
    const result = lint(["--body-file", write("draft.md", TASK)]);

    expect(result).toEqual({ status: 0, lines: ["spec-lint: 0 blocking, 0 notes"] });
  });
});
