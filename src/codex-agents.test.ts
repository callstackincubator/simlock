import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "codex-agents.mjs");
const SOURCES = join(ROOT, ".claude", "agents");
const TWINS = join(ROOT, ".codex", "agents");

describe("codex-agents.mjs", () => {
  it("finds one committed Codex agent per .claude/agents file, each current with its source", () => {
    const expected = readdirSync(SOURCES)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ".toml"))
      .sort();
    expect(readdirSync(TWINS).sort()).toEqual(expected);

    const check = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" });
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
  });

  it("gives a Codex agent its source's name, description, effort and text, a line for each skill the source preloads, and no model", () => {
    const source = readFileSync(join(SOURCES, "implementer.md"), "utf8");
    const twin = readFileSync(join(TWINS, "implementer.toml"), "utf8");
    const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(source)?.[1] ?? "";
    const body = source.slice(source.indexOf("\n---\n", 4) + 5).trim();

    expect(twin).toContain('name = "implementer"');
    expect(twin).toContain(`description = ${JSON.stringify(field("description"))}`);
    expect(twin).toContain(`model_reasoning_effort = ${JSON.stringify(field("effort"))}`);
    expect(twin).not.toMatch(/^model = /m);
    expect(twin).toContain("developer_instructions = '''\nYou run on Codex.");
    expect(twin).toContain("- Read `.agents/skills/write-tests/SKILL.md` before you start");
    expect(twin.endsWith(`\n\n${body}\n'''\n`)).toBe(true);

    const lens = readFileSync(join(TWINS, "spec-reviewer.toml"), "utf8");
    expect(lens).not.toContain(".agents/skills/");
  });
});
