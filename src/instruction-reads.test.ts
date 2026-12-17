import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "instruction-reads.mjs",
);
const CWD = "/work/simlock";
const T0 = "2026-12-01T10:00:00.000Z";

let nextId = 0;
const said = (text: string) =>
  JSON.stringify({ type: "user", timestamp: T0, cwd: CWD, message: { content: text } });
const typed = (text: string) =>
  JSON.stringify({ type: "user", cwd: CWD, message: { content: [{ type: "text", text }] } });
const quoted = (text: string) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", content: [{ type: "text", text }] }] },
  });
const block = (name: string, input: Record<string, unknown>, id: string) =>
  JSON.stringify({
    type: "assistant",
    message: { id: "one-message", content: [{ type: "tool_use", id, name, input }] },
  });
const called = (name: string, input: Record<string, unknown>) => block(name, input, `t${nextId++}`);
const command = (name: string) => `<command-name>${name}</command-name>`;

function reads(transcripts: Record<string, string[]>, ...args: string[]): string {
  const config = mkdtempSync(join(tmpdir(), "instruction-reads-"));
  for (const [path, lines] of Object.entries(transcripts)) {
    const file = join(config, "projects", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${lines.join("\n")}\n`);
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: config },
  }).stdout;
}

const TAG = "ledger: pr=7 issue=3 stage=build round=- role=implementer lens=-\nbuild";

describe("instruction-reads.mjs", () => {
  it("counts per role the runs that opened each instruction file, and per skill the runs that loaded it, edited its paths, and edited them without it", () => {
    const out = reads({
      "a/s1.jsonl": [
        said(TAG),
        typed(`${command("write-tests")}\n<skill-format>true</skill-format>`),
        called("Bash", { command: "sed -n 1,40p docs/internal/agent-rules/testing.md" }),
        called("Read", { file_path: `${CWD}/.agents/skills/implement/references/build.md` }),
        called("Read", { file_path: `${CWD}/.claude/skills/implement/references/build.md` }),
        called("Edit", { file_path: `${CWD}/src/core/lease.test.ts` }),
        called("Write", { file_path: "/other/checkout/src/bus/index.ts" }),
        called("Edit", { file_path: "/tmp/scratch/notes.md" }),
      ],
      "a/s2.jsonl": [
        said(TAG),
        quoted(command("write-tests")),
        called("Edit", { file_path: "ui/src/screens/pool.dom.test.tsx" }),
        called("Read", { file_path: `${CWD}/src/bus/index.ts` }),
      ],
      "a/s3.jsonl": [said("no tag"), called("Skill", { skill: "deliver" })],
    });

    expect(out).toBe(
      [
        "# Instruction files opened per role",
        "",
        "## build/implementer: 2 runs",
        "",
        "| File | Runs that opened it |",
        "| --- | --: |",
        "| .agents/skills/implement/references/build.md | 1/2 |",
        "| docs/internal/agent-rules/testing.md | 1/2 |",
        "",
        "| Skill | Runs that loaded it | Runs that edited its paths | Of those, without it |",
        "| --- | --: | --: | --: |",
        "| add-event | 0/2 | 1 | 1 |",
        "| write-tests | 1/2 | 2 | 1 |",
        "",
        "",
      ].join("\n"),
    );
  });

  it("with --sessions, adds the untagged transcripts of this repository's folders, a session's own apart from its sub-agents', and counts only this repository's skills", () => {
    const out = reads(
      {
        "-Users-a-simlock/s1.jsonl": [
          said("deliver the next one"),
          called("Skill", { skill: "deliver" }),
          typed(command("/write-tests")),
          typed(command("/compact")),
          called("Skill", { skill: "anthropic-skills:pdf" }),
        ],
        "-Users-a--t3-worktrees-simlock-t1/s2.jsonl": [said("fix it")],
        "-Users-a--t3-worktrees-simlock-t1/s2/subagents/agent-1.jsonl": [
          said("explore"),
          called("Skill", { skill: "add-event" }),
        ],
        "-Users-a-simlocker/s3.jsonl": [said("other"), called("Skill", { skill: "deliver" })],
      },
      "--sessions",
      "--repo",
      "simlock",
    );

    expect(out).toContain(
      [
        "## session/main: 2 runs",
        "",
        "| File | Runs that opened it |",
        "| --- | --: |",
        "",
        "| Skill | Runs that loaded it | Runs that edited its paths | Of those, without it |",
        "| --- | --: | --: | --: |",
        "| deliver | 1/2 | 0 | 0 |",
        "| write-tests | 1/2 | 0 | 0 |",
        "",
      ].join("\n"),
    );
    expect(out).toContain(
      ["## session/sub-agent: 1 runs", "", "| File | Runs that opened it |", "| --- | --: |"].join(
        "\n",
      ),
    );
    expect(out).toContain("| add-event | 1/1 | 0 | 0 |");
  });

  it("counts every tool call of an API message that is written as one record per block", () => {
    const out = reads({
      "a/s1.jsonl": [
        said(TAG),
        block("Bash", { command: "cat docs/internal/agent-rules/testing.md" }, "t-a"),
        block("Bash", { command: "cat docs/internal/agent-rules/coding.md" }, "t-b"),
        block("Edit", { file_path: `${CWD}/src/a.test.ts` }, "t-c"),
        block("Skill", { skill: "write-tests" }, "t-d"),
      ],
    });

    expect(out).toContain("| docs/internal/agent-rules/coding.md | 1/1 |");
    expect(out).toContain("| docs/internal/agent-rules/testing.md | 1/1 |");
    expect(out).toContain("| write-tests | 1/1 | 1 | 0 |");
  });

  it("says so when no run matches", () => {
    expect(reads({ "a/s1.jsonl": [said("no tag")] })).toBe("No tagged runs.\n");
    expect(reads({ "a/s1.jsonl": [said("no tag")] }, "--sessions", "--repo", "simlock")).toBe(
      "No runs.\n",
    );
  });
});
