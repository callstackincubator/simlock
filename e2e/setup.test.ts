import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { renderSkill } from "../src/instructions/index.js";
import {
  mintJoinToken,
  REPO_ROOT,
  waitFor,
  withDaemon,
  withHttpDaemon,
  type TestEnv,
} from "./helpers/index.js";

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

/** why: a pseudo-terminal has no size until someone gives it one. */
const AT_80_BY_24 = 'stty cols 80 rows 24 && exec "$0" "$@"';

const VISIT_LIMIT_MS = 60_000;

/** why: types each step's keys once its text is on the screen after the step before, as a person would. A visit that never gets there ends at the limit: a group of its own takes the wrapper, and the terminal that goes away with it takes the wizard. */
function inTerminal(
  env: NodeJS.ProcessEnv,
  { cwd, steps }: { cwd: string; steps: readonly (readonly [text: string, keys: string])[] },
): Promise<{ code: number | null; screen: string }> {
  return new Promise((resolve, reject) => {
    const cli = [process.execPath, join(REPO_ROOT, "dist/cli/main.js"), "setup"];
    const child = spawn("python3", ["-c", IN_A_TERMINAL, "sh", "-c", AT_80_BY_24, ...cli], {
      cwd,
      env,
      detached: true,
    });
    let screen = "";
    let step = 0;
    let read = 0;
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      screen += text;
      const [wanted, keys = ""] = steps[step] ?? [];
      if (wanted === undefined || !screen.includes(wanted, read)) return;
      step += 1;
      read = screen.length;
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

/** why: a gateway of its own on a free port, as a worker on another machine dials it. */
async function gatewayOnAPort(): Promise<{ gateway: TestEnv; url: string }> {
  const { env: gateway, port } = await withHttpDaemon((free) => ({
    configOverrides: { http: { enabled: true, host: "127.0.0.1", port: free } },
    role: "gateway",
    driver: "none",
  }));
  return { gateway, url: `ws://127.0.0.1:${String(port)}` };
}

async function gatewayState(worker: TestEnv): Promise<string | undefined> {
  const { json } = await worker.cli(["status", "--json"]);
  return (json as { gateway?: { state: string } }).gateway?.state;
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
    "opens the wizard in a real terminal with the fleet, which a key skips without an answer to the first question, and Ctrl-C there gives the terminal back and leaves no service or skill",
    async () => {
      const env = await withDaemon({ mode: "auto" });
      const { home, project } = await operatorDirectories(env);
      const visit = await inTerminal(
        { ...env.env, HOME: home, TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "" },
        {
          cwd: project,
          steps: [
            ["\u2580", "\r"],
            ["How will you use Simlock here?", "\u0003"],
          ],
        },
      );
      expect(visit.code, visit.screen).toBe(130);
      expect(visit.screen).toContain(" SIMLOCK ");
      expect(visit.screen).toContain("Stopped. Nothing more was changed.");
      expect(visit.screen).not.toContain("Checking this machine");
      expect(visit.screen.lastIndexOf("\u001b[?25h")).toBeGreaterThan(
        visit.screen.lastIndexOf("\u001b[?25l"),
      );
      expect(await readdir(home)).toEqual([]);
    },
  );

  it("a join of another gateway with a bad token exits 1 and leaves the worker connected to the old one, and with a good token moves it, with no token in the output or the log", async () => {
    const [{ gateway: a, url: urlA }, { gateway: b, url: urlB }] = await Promise.all([
      gatewayOnAPort(),
      gatewayOnAPort(),
    ]);
    const tokenA = await mintJoinToken(a);
    const tokenB = await mintJoinToken(b);
    const bad = "slk_not-a-token-of-this-gateway";
    const worker = await withDaemon({
      mode: "auto",
      configOverrides: { gateway: { url: urlA, token: tokenA, label: "mac-mini-2" } },
    });
    const { project } = await operatorDirectories(worker);
    await writeFile(join(project, "bad"), `${bad}\n`);
    await writeFile(join(project, "good"), `${tokenB}\n`);
    await worker.startDaemon();
    await waitFor(async () => (await gatewayState(worker)) === "connected", {
      label: "the worker joins A",
    });
    const config = await readFile(worker.configPath, "utf8");
    const joinB = (file: string) =>
      worker.cli(["setup", "--as", "worker", "--join", urlB, "--join-token-file", file, "--json"], {
        cwd: project,
      });

    const refused = await joinB("./bad");
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.json).toMatchObject({
      steps: expect.arrayContaining([
        {
          step: "join",
          outcome: "failed",
          reason: expect.stringMatching(/^refused: .*HTTP 401.*The old settings are back\.$/),
        },
      ]),
    });
    expect(JSON.parse(await readFile(worker.configPath, "utf8"))).toEqual(JSON.parse(config));
    expect(await gatewayState(worker)).toBe("connected");
    expect((await a.cli(["worker", "list"])).stdout).toContain("(mac-mini-2): connected");
    expect((await b.cli(["worker", "list"])).stdout).not.toContain("mac-mini-2");

    const joined = await joinB("./good");
    expect(joined.code, joined.stdout + joined.stderr).toBe(0);
    expect(joined.json).toMatchObject({
      steps: expect.arrayContaining([expect.objectContaining({ step: "join", outcome: "done" })]),
    });
    expect((await b.cli(["worker", "list"])).stdout).toContain("(mac-mini-2): connected");

    const seen = [refused, joined].map(({ stderr, stdout }) => stdout + stderr);
    seen.push(await readFile(worker.logPath, "utf8"));
    for (const token of [tokenA, tokenB, bad]) expect(seen.join("\n")).not.toContain(token);
  });
});
