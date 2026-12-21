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
  "manual-hook.mjs",
);

function checkout(label: string): string {
  // why: a command line names a path with "/" on every host, as a shell does.
  const root = mkdtempSync(join(tmpdir(), "manual-hook-repo-")).replaceAll("\\", "/");
  for (const dir of ["src/a/b", "src/c", "ui/src"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "# Root\n");
  writeFileSync(join(root, "src/a/AGENTS.md"), `# A of ${label}\n`);
  writeFileSync(join(root, "src/a/b/AGENTS.md"), `# B of ${label}\n`);
  writeFileSync(join(root, "ui/AGENTS.md"), `# UI of ${label}\n`);
  return root;
}

function call(state: string, input: object): string {
  const out = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, TMPDIR: state, TEMP: state, TMP: state },
  }).stdout;
  return out === "" ? "" : JSON.parse(out).hookSpecificOutput.additionalContext;
}

function bash(state: string, cwd: string, command: string, agent?: string): string {
  return call(state, {
    session_id: "s1",
    ...(agent === undefined ? {} : { agent_id: agent }),
    cwd,
    tool_name: "Bash",
    tool_input: { command },
  });
}

describe("manual-hook.mjs", () => {
  it("sends the manual of every folder down to the file a command reads, top one first", () => {
    const state = mkdtempSync(join(tmpdir(), "manual-hook-"));
    const repo = checkout("main");

    const said = bash(state, repo, "sed -n 1,40p src/a/b/index.ts");

    expect(said).toContain("Module manual src/a/AGENTS.md");
    expect(said).toContain("# A of main");
    expect(said.indexOf("# A of main")).toBeLessThan(said.indexOf("# B of main"));
    expect(said).not.toContain("# Root");
  });

  it("sends each manual once per agent, and again to another agent", () => {
    const state = mkdtempSync(join(tmpdir(), "manual-hook-"));
    const repo = checkout("main");

    expect(bash(state, repo, "cat src/a/x.ts", "agent-1")).toContain("# A of main");
    expect(bash(state, repo, "rg -n foo src/a/y.ts", "agent-1")).toBe("");
    expect(bash(state, repo, "rg -n foo src/a/b/z.ts", "agent-1")).toContain("# B of main");
    expect(bash(state, repo, "cat src/a/x.ts", "agent-2")).toContain("# A of main");
  });
});
