import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "agy-agents.mjs");
const SOURCES = join(ROOT, ".claude", "agents");
const TWINS = join(ROOT, ".agents", "agents");

describe("agy-agents.mjs", () => {
  it("finds one committed Antigravity agent per .claude/agents file, each current with its source", () => {
    const expected = readdirSync(SOURCES)
      .filter((f) => f.endsWith(".md"))
      .sort();
    expect(readdirSync(TWINS).sort()).toEqual(expected);

    const check = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" });
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
  });

  it("gives an Antigravity agent its source's name, description and text, Antigravity's names for the tools it has, a line for each skill the source preloads, and no model", () => {
    const source = readFileSync(join(SOURCES, "implementer.md"), "utf8");
    const twin = readFileSync(join(TWINS, "implementer.md"), "utf8");
    const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(source)?.[1] ?? "";
    const body = source.slice(source.indexOf("\n---\n", 4) + 5).trim();
    const head = twin.slice(0, twin.indexOf("\n---\n", 4));

    expect(head).toContain("\nname: implementer\n");
    expect(head).toContain(`\ndescription: ${field("description")}\n`);
    expect(head).toContain("\nsubagent: true\nmainAgent: false");
    expect(head).not.toMatch(/^model:/m);
    expect(head).toContain(
      "\ntools:\n  - run_command\n  - read_file\n  - edit_file\n  - write_file\n  - invoke_subagent\n  - manage_subagents\n  - search_web\n  - send_message\n",
    );
    expect(twin).toContain("\n---\n\nYou run on Antigravity.");
    expect(twin).toContain("- Read `.agents/skills/write-tests/SKILL.md` before you start");
    expect(twin.endsWith(`\n\n${body}\n`)).toBe(true);

    const lens = readFileSync(join(TWINS, "spec-reviewer.md"), "utf8");
    expect(lens).toContain("\ntools:\n  - read_file\n  - send_message\nsubagent: true");
    expect(lens).not.toContain(".agents/skills/");
  });
});
