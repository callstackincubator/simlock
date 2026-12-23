import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { renderSkill } from "../src/instructions/index.js";
import { REPO_ROOT, withDaemon, type TestEnv } from "./helpers/index.js";

async function operatorDirectories(env: TestEnv): Promise<{ home: string; project: string }> {
  const home = join(env.home, "operator-home");
  const project = join(env.home, "project");
  await mkdir(home);
  await mkdir(project);
  return { home, project };
}

async function fakeClaude(env: TestEnv): Promise<{ bin: string; record: string }> {
  const bin = join(env.home, "bin");
  const record = join(env.home, "claude-args");
  await mkdir(bin);
  await writeFile(join(bin, "claude"), `#!/bin/sh\nprintf '%s ' "$@" > '${record}'\nexit 0\n`);
  await chmod(join(bin, "claude"), 0o755);
  return { bin, record };
}

// why: Node cannot open a pseudo-terminal, and Python's `pty` is on every POSIX host that runs these tests.
const IN_A_TERMINAL =
  "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";

const VISIT_LIMIT_MS = 60_000;

/** why: types `keys` once `question` is on the screen, as a person would. A visit that never gets there ends at the limit: a group of its own takes the wrapper, and the terminal that goes away with it takes the wizard. */
function inTerminal(
  env: NodeJS.ProcessEnv,
  { cwd, keys, question }: { cwd: string; keys: string; question: string },
): Promise<{ code: number | null; screen: string }> {
  return new Promise((resolve, reject) => {
    const cli = [process.execPath, join(REPO_ROOT, "dist/cli/main.js"), "setup"];
    const child = spawn("python3", ["-c", IN_A_TERMINAL, ...cli], { cwd, env, detached: true });
    let screen = "";
    let typed = false;
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      screen += text;
      if (typed || !screen.includes(question)) return;
      typed = true;
      child.stdin.write(keys);
    });
    const limit = setTimeout(() => {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      reject(new Error(`The visit did not end. On the screen: ${screen}`));
    }, VISIT_LIMIT_MS);
    child.once("error", (error) => {
      clearTimeout(limit);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(limit);
      resolve({ code, screen });
    });
  });
}

describe("simlock setup", () => {
  it("writes the skill where each tool reads it and connects MCP through the tool's command, for real, and reports the machine", async () => {
    const env = await withDaemon({ mode: "auto" });
    const { home, project } = await operatorDirectories(env);

    const result = await env.cli(["setup", "--tool", "claude-code"], {
      cwd: project,
      env: { HOME: home },
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(
      /^machine {6}(not checked: .+|(ios (ok|missing|unavailable)[^,\n]*, )?android .+)$/m,
    );
    expect(await readFile(join(home, ".claude/skills/simlock/SKILL.md"), "utf8")).toBe(
      renderSkill(),
    );

    const { bin, record } = await fakeClaude(env);
    const mcp = await env.cli(["setup", "--tool", "claude-code", "--mcp"], {
      cwd: project,
      env: { HOME: home, PATH: bin },
    });
    expect(mcp.code).toBe(0);
    expect(mcp.stdout).toContain("claude-code  mcp    connected\n");
    expect(await readFile(record, "utf8")).toBe("mcp add -s user simlock -- simlock mcp ");

    const noCodex = await env.cli(["setup", "--tool", "codex", "--mcp"], {
      cwd: project,
      env: { HOME: home, PATH: bin },
    });
    expect(noCodex.code).toBe(0);
    expect(noCodex.stdout).toContain("codex        mcp    skipped  (codex not found)\n");
    expect(await readFile(join(home, ".agents/skills/simlock/SKILL.md"), "utf8")).toBe(
      renderSkill(),
    );

    const other = join(env.home, "other-home");
    await mkdir(other);
    const projectScope = await env.cli(["setup", "--project", "--tool", "codex", "--no-mcp"], {
      cwd: project,
      env: { HOME: other, PATH: bin },
    });
    expect(projectScope.code).toBe(0);
    expect(await readFile(join(project, ".agents/skills/simlock/SKILL.md"), "utf8")).toBe(
      renderSkill(),
    );
    expect(await readdir(other)).toEqual([]);
  });

  it("sets up the worker by flags: starts it, reports each step as JSON, installs no service unasked, and a second run changes nothing", async () => {
    const env = await withDaemon({ mode: "auto" });
    const { home, project } = await operatorDirectories(env);
    const setup = ["setup", "--as", "worker", "--user", "--tool", "claude-code", "--json"];
    const options = { cwd: project, env: { HOME: home } };

    const first = await env.cli(setup, options);
    expect(first.code, first.stderr).toBe(0);
    const report = JSON.parse(first.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({
      as: "worker",
      steps: [
        { step: "service", outcome: "skipped" },
        { step: "machine", outcome: "done" },
        { step: "agents", outcome: "done" },
      ],
      scope: "user",
      tools: [{ tool: "claude-code", skill: { status: "wrote" } }],
    });
    const skill = join(home, ".claude/skills/simlock/SKILL.md");
    expect(await readFile(skill, "utf8")).toBe(renderSkill());
    expect((await env.cli(["daemon", "status"], options)).stdout).toContain(
      "Service: not installed",
    );

    const again = await env.cli(setup, options);
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({
      steps: [{ outcome: "skipped" }, { outcome: "unchanged" }, { outcome: "unchanged" }],
      tools: [{ skill: { status: "unchanged" } }],
    });

    const wrong = await env.cli(["setup", "--as", "gateway"], options);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("--as takes worker");
  });

  it.skipIf(process.platform === "win32")(
    "opens the wizard in a real terminal, and Ctrl-C at its first question gives the terminal back and leaves no service or skill",
    async () => {
      const env = await withDaemon({ mode: "auto" });
      const { home, project } = await operatorDirectories(env);
      const visit = await inTerminal(
        { ...env.env, HOME: home, TERM: "xterm-256color" },
        { cwd: project, keys: "\u0003", question: "When should Simlock start?" },
      );
      expect(visit.code, visit.screen).toBe(130);
      expect(visit.screen).toContain("Stopped. Nothing more was changed.");
      expect(visit.screen.lastIndexOf("\u001b[?25h")).toBeGreaterThan(
        visit.screen.lastIndexOf("\u001b[?25l"),
      );
      expect(await readdir(home)).toEqual([]);
    },
  );
});
