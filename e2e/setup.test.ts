import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { renderSkill } from "../src/instructions/index.js";
import { mcpClient } from "./helpers/mcp.js";
import {
  mintJoinToken,
  pidsHoldingSocket,
  REPO_ROOT,
  setGatewayPort,
  startOnFreePort,
  waitFor,
  withDaemon,
  withHttpDaemon,
  type CliResult,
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
// Before 3.10 its `spawn` waits for stdin after the terminal ended, unless the read fails.
const IN_A_TERMINAL = `
import os, pty, sys
def read(fd):
    data = os.read(fd, 1024)
    if not data:
        raise OSError
    return data
sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:], read)))
`;

/** why: a pseudo-terminal has no size until someone gives it one. */
const AT_80_BY_24 = 'stty cols 80 rows 24 && exec "$0" "$@"';

const VISIT_LIMIT_MS = 60_000;

type Keys = string | ((screen: string) => string);

function typedAt(keys: Keys, screen: string): string {
  return typeof keys === "string" ? keys : keys(screen);
}

const NO_SERVICE = "Only when an agent needs it";

/** why: macOS has one start more than the others, and Enter on a number that is not there takes the first, which installs a real service. Ctrl-C when none is shown. */
function numberOf(choice: string): (screen: string) => string {
  return (screen) => {
    const line = screen.split("\n").find((text) => text.includes(choice));
    const number = /(\d+)\. /.exec(line ?? "")?.[1];
    return number === undefined ? "\u0003" : `${number}\r`;
  };
}

/** why: types each step's keys once its text is on the screen after the step before, as a person would. A visit that never gets there ends at the limit: a group of its own takes the wrapper, and the terminal that goes away with it takes the wizard. */
function inTerminal(
  env: NodeJS.ProcessEnv,
  {
    argv = [join(REPO_ROOT, "dist/cli/main.js"), "setup"],
    cwd,
    steps,
    signal,
  }: {
    argv?: readonly string[];
    cwd: string;
    steps: readonly (readonly [text: string, keys: Keys])[];
    /** why: sent to the wizard alone once the last text is on the screen, since the terminal must stay to show what it says. */
    signal?: "SIGHUP" | "SIGTERM" | undefined;
  },
): Promise<{ code: number | null; screen: string }> {
  return new Promise((resolve, reject) => {
    const cli = [process.execPath, ...argv];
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
      const typed = typedAt(keys, screen.slice(read));
      step += 1;
      read = screen.length;
      child.stdin.write(typed);
      if (signal === undefined || step < steps.length) return;
      const pids = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
      for (const line of pids.split("\n")) {
        const [pid, ...command] = line.trim().split(/\s+/);
        if (command.join(" ") === cli.join(" ")) {
          const parent = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
            encoding: "utf8",
          });
          if (Number(parent) === child.pid) process.kill(Number(pid), signal);
        }
      }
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

/** why: the two copies an `npx simlock` run meets, laid out as npm does, with no registry: the one in npm's cache that runs, and the global one of the same version. */
async function npxCopies(
  env: TestEnv,
): Promise<{ npx: string; installed: string; npm: NodeJS.ProcessEnv }> {
  const prefix = join(env.home, "npm");
  const npx = join(env.home, "npm-cache/_npx/1/node_modules/simlock");
  const installed = join(prefix, "lib/node_modules/simlock");
  await Promise.all(
    [npx, installed].map(async (copy) => {
      await mkdir(copy, { recursive: true });
      await cp(join(REPO_ROOT, "package.json"), join(copy, "package.json"));
      await cp(join(REPO_ROOT, "dist"), join(copy, "dist"), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
      await symlink(join(REPO_ROOT, "node_modules"), join(copy, "node_modules"));
    }),
  );
  const npm = {
    npm_command: "exec",
    npm_lifecycle_event: "npx",
    npm_lifecycle_script: "simlock",
    npm_node_execpath: process.execPath,
    INIT_CWD: env.home,
    npm_config_prefix: prefix,
    npm_config_global_prefix: prefix,
    npm_config_globalconfig: join(prefix, "etc/npmrc"),
    npm_config_noproxy: "",
    npm_config_cache: join(env.home, "npm-cache"),
  };
  return { npx, installed, npm };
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

function outcomes({ json }: CliResult): Record<string, string> {
  const { steps } = json as { steps: { step: string; outcome: string }[] };
  return Object.fromEntries(steps.map(({ outcome, step }) => [step, outcome]));
}

function gatewayLog(env: TestEnv): Promise<string> {
  return readFile(join(env.home, "gateway", "daemon.log"), "utf8").catch(() => "");
}

/** why: another process can take a free port before the gateway binds it, and the setup then runs again on a new one. */
async function setUpOnFreePort(
  env: TestEnv,
  flags: readonly string[],
): Promise<{ port: number; result: CliResult }> {
  const { port, started: result } = await startOnFreePort(async (free) => {
    const before = (await gatewayLog(env)).length;
    const set = await setGatewayPort(env, free);
    expect(set.code, set.stderr).toBe(0);
    const done = await env.cli(["setup", ...flags, "--json"]);
    if ((await gatewayLog(env)).slice(before).includes("EADDRINUSE")) {
      throw Object.assign(new Error("the gateway lost its port"), { code: "EADDRINUSE" });
    }
    return done;
  });
  return { port, result };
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

    const wrong = await env.cli(["setup", "--as", "gateways"], options);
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

  it.skipIf(process.platform === "win32")(
    "bare simlock run by npx opens the wizard once, in the installed copy and with the fleet, and Ctrl-C there ends npx's command with 130",
    async () => {
      const env = await withDaemon({ mode: "auto" });
      const { home, project } = await operatorDirectories(env);
      const { npm, npx } = await npxCopies(env);
      const visit = await inTerminal(
        {
          ...env.env,
          ...npm,
          HOME: home,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
          NO_COLOR: "",
        },
        {
          argv: [join(npx, "dist/cli/main.js")],
          cwd: project,
          steps: [
            ["\u2580", "\r"],
            ["How will you use Simlock here?", "\u0003"],
          ],
        },
      );
      expect(visit.code, visit.screen).toBe(130);
      expect(visit.screen.split("Stopped. Nothing more was changed.")).toHaveLength(2);
      expect(visit.screen.split(" SIMLOCK ")).toHaveLength(2);
      expect(visit.screen).not.toContain("Install simlock");
    },
  );

  it.skipIf(process.platform === "win32").each(["daemon start", "mcp"])(
    "a worker that a command run by npx starts has none of npm's variables or folders of that run, and has the person's token (%s)",
    async (command) => {
      const env = await withDaemon({ mode: "auto" });
      const { npm, npx } = await npxCopies(env);
      const bin = join(env.home, "project/node_modules/.bin");
      const gyp = "/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin";
      const run = {
        ...npm,
        NPM_TOKEN: "of-the-person",
        PATH: `${bin}:${gyp}:${process.env.PATH ?? ""}`,
      };
      if (command === "mcp") {
        const agent = await mcpClient({ ...env.env, ...run });
        await agent.client.callTool({ name: "list_devices", arguments: {} });
        await agent.close();
      } else {
        const entry = join(npx, "dist/cli/main.js");
        const started = await env.cli(["daemon", "start"], { env: run, entry });
        expect(started.code, started.stderr).toBe(0);
      }
      const [pid] = await pidsHoldingSocket(env.socketPath);
      // why: with `e` ps prints the environment behind the command.
      const worker = execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
      });
      expect(worker).toContain(`npm_config_prefix=${npm.npm_config_prefix ?? ""}`);
      expect(worker).not.toMatch(
        /\s(INIT_CWD|npm_(command|lifecycle_\w+|node_execpath)|npm_config_(global_prefix|globalconfig|noproxy))=/,
      );
      expect(worker).toContain("NPM_TOKEN=of-the-person");
      expect(worker).not.toContain(bin);
      expect(worker).not.toContain(gyp);
    },
  );

  it.skipIf(process.platform === "win32")(
    "setup --install-cli run by npx starts the worker from the installed copy, and the worker starts again once npx's cache is gone",
    async () => {
      const env = await withDaemon({ mode: "auto" });
      const { home, project } = await operatorDirectories(env);
      const { installed, npm, npx } = await npxCopies(env);
      const options = { cwd: project, env: { ...npm, HOME: home } };
      const workerCommands = async () =>
        (await pidsHoldingSocket(env.socketPath)).map((pid) =>
          execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }),
        );

      const done = await env.cli(["setup", "--install-cli", "--as", "worker", "--json"], {
        ...options,
        entry: join(npx, "dist/cli/main.js"),
      });
      expect(done.code, done.stdout + done.stderr).toBe(0);
      expect(outcomes(done)).toMatchObject({ "install-cli": "unchanged", machine: "done" });
      expect(await workerCommands()).toEqual([
        expect.stringContaining(join(installed, "dist/daemon/main.js")),
      ]);

      await rm(join(env.home, "npm-cache"), { recursive: true });
      const again = await env.cli(["daemon", "restart"], {
        cwd: project,
        env: { HOME: home },
        entry: join(installed, "dist/cli/main.js"),
      });
      expect(again.code, again.stderr).toBe(0);
      expect(await workerCommands()).toEqual([
        expect.stringContaining(join(installed, "dist/daemon/main.js")),
      ]);
    },
  );

  it("--install by flags downloads what the disk has room for, changes nothing for a version that is there, and leaves a machine that leases the new one", async () => {
    const env = await withDaemon({ mode: "auto" });
    const { project } = await operatorDirectories(env);
    const offered = (version: string, bytes: number) => ({ version, bytes, estimated: false });
    await env.driverScript.set({
      ios: {
        availableOsVersions: ["26.0"],
        knownModels: ["iPhone 16"],
        offeredComponents: [offered("26.0", 1), offered("18.5", 1), offered("18.4", 2 ** 52)],
      },
      android: { availableOsVersions: ["35"], offeredComponents: [offered("36", 1)] },
    });
    const setup = (...names: readonly string[]) =>
      env.cli(
        ["setup", "--as", "worker", ...names.flatMap((name) => ["--install", name]), "--json"],
        { cwd: project },
      );

    const tooMuch = await setup("android:36", "ios:18.4");
    expect(tooMuch.code, tooMuch.stderr).toBe(1);
    expect(tooMuch.stdout).toContain("Nothing was downloaded");

    const done = await setup("ios:latest", "ios:18.5", "android:36");
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect((JSON.parse(done.stdout) as { steps: object[] }).steps.slice(-3)).toEqual([
      { step: "install", platform: "ios", version: "26.0", outcome: "unchanged" },
      { step: "install", platform: "ios", version: "18.5", outcome: "done" },
      { step: "install", platform: "android", version: "36", outcome: "done" },
    ]);
    const lease = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--os",
      "18.5",
      "--detach",
    ]);
    expect(lease.code, lease.stderr).toBe(0);
  });

  // why: Windows gives a program no SIGINT from another one.
  it.skipIf(process.platform === "win32")(
    "a stop before the first progress says that the worker may go on, and the same command again joins that download on a disk with room for one",
    async () => {
      const env = await withDaemon({
        mode: "auto",
        configOverrides: { diskPressure: { freeBytesThreshold: 1 } },
      });
      const { project } = await operatorDirectories(env);
      const script = (bytes: number) =>
        env.driverScript.set({
          ios: {
            availableOsVersions: ["18.4"],
            componentBytes: bytes,
            offeredComponents: [{ version: "26.4", bytes, estimated: false }],
            latencyMs: { findComponent: 2_000, installComponent: 5_000 },
          },
        });
      await script(1);
      const { platforms } = (await env.cli(["component", "list", "--available", "--json"]))
        .json as {
        platforms: { platform: string; disk: { freeBytes: number; keepFreeBytes: number } }[];
      };
      const disk = platforms.find(({ platform }) => platform === "ios")?.disk;
      if (disk === undefined) throw new Error("the worker named no disk");
      await script(Math.floor((disk.freeBytes - disk.keepFreeBytes) * 0.7));

      const argv = ["setup", "--as", "worker", "--install", "ios:26.4", "--json"];
      const first = env.cliBackground(argv);
      const installs = async () =>
        ((await env.cli(["status", "--json"])).json as { installs?: { state: string }[] }).installs;
      await waitFor(async () => (await installs())?.[0]?.state === "waiting", {
        label: "the worker looks for the version",
      });
      first.kill("SIGINT");
      const stopped = await first.waitForExit();
      expect(stopped.code, stopped.stdout + stopped.stderr).toBe(130);
      expect(stopped.stderr).not.toContain('"stage"');
      expect(stopped.stdout).toContain("the worker may go on with it");

      await waitFor(async () => (await installs())?.[0]?.state === "downloading", {
        label: "the worker downloads",
      });
      const again = await env.cli(argv, { cwd: project });
      expect(again.code, again.stdout + again.stderr).toBe(0);
      expect(again.json).toMatchObject({
        steps: expect.arrayContaining([
          { step: "install", platform: "ios", version: "26.4", outcome: "done" },
        ]),
      });
      const calls = await env.driverLog.calls();
      expect(calls.filter(({ operation }) => operation === "installComponent")).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["Ctrl-C", undefined],
    ["SIGTERM", "SIGTERM"],
    ["a closed terminal", "SIGHUP"],
  ] as const)(
    "%s during a download in a real terminal ends the wizard with 130 and how to follow it, and the worker finishes the download",
    async (_how, signal) => {
      const env = await withDaemon({ mode: "auto" });
      const { home, project } = await operatorDirectories(env);
      await env.driverScript.set({
        ios: {
          availableOsVersions: ["18.4"],
          offeredComponents: [{ version: "26.0", bytes: 1, estimated: false }],
          latencyMs: { installComponent: 3_000 },
        },
        android: { missingPrerequisites: [] },
      });
      const cli = join(REPO_ROOT, "dist/cli/main.js");
      const visit = await inTerminal(
        { ...env.env, HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm-256color", NO_COLOR: "1" },
        {
          argv: [cli, "setup"],
          cwd: project,
          steps: [
            ["How will you use Simlock here?", "\r"],
            [NO_SERVICE, numberOf(NO_SERVICE)],
            ["Where should your agents find Simlock?", "\r"],
            ["Which iOS versions should your agents get?", " \r"],
            ["downloading", signal === undefined ? "\u0003" : ""],
          ],
          signal,
        },
      );
      expect(visit.code, visit.screen).toBe(130);
      expect(visit.screen).toContain("The worker may go on with iOS 26.0.");
      expect(visit.screen).toContain("Stopped. Everything else is set up.");
      expect(visit.screen.lastIndexOf("\u001b[?25h")).toBeGreaterThan(
        visit.screen.lastIndexOf("\u001b[?25l"),
      );
      await waitFor(
        async () => (await env.cli(["component", "list"])).stdout.includes('"version":"26.0"'),
        { label: "the worker finishes the download" },
      );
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

  it("sets up a gateway and joins this machine's worker to it over loopback, with no token in any output or log, and a second run makes no token", async () => {
    const env = await withDaemon({ mode: "auto" });
    try {
      const { port, result: first } = await setUpOnFreePort(env, ["--as", "gateway+worker"]);
      expect(first.code, first.stdout + first.stderr).toBe(0);
      expect(outcomes(first)).toMatchObject({ gateway: "done", machine: "done", join: "done" });
      const { gateway } = JSON.parse(await readFile(env.configPath, "utf8")) as {
        gateway: { url: string; token: string };
      };
      expect(gateway.url).toBe(`ws://127.0.0.1:${String(port)}`);
      const list = await env.cli(["--gateway", "worker", "list"]);
      expect(list.stdout).toContain(": connected");

      const again = await env.cli(["setup", "--as", "gateway+worker", "--json"]);
      expect(again.code, again.stdout + again.stderr).toBe(0);
      expect(outcomes(again)).toMatchObject({ gateway: "unchanged", join: "unchanged" });
      const tokens = await env.cli(["--gateway", "token", "list"]);
      expect((tokens.json as { tokens: object[] }).tokens).toMatchObject([
        { role: "worker", label: "this machine" },
      ]);
      const seen = [first, again].map(({ stderr, stdout }) => stdout + stderr);
      seen.push(await readFile(env.logPath, "utf8"), await gatewayLog(env));
      expect(seen.join("\n")).not.toContain(gateway.token);
    } finally {
      await env.cli(["--gateway", "daemon", "stop"]);
    }
  });

  it("leaves a gateway running whose public address does not answer, exits 1, and answers the new secrets once", async () => {
    const env = await withDaemon({ mode: "auto" });
    try {
      const { port, result } = await setUpOnFreePort(env, [
        "--as",
        "gateway",
        "--public-url",
        "https://gateway.invalid",
        "--new-operator-token",
        "alex-laptop",
        "--new-join-token",
        "mac-mini-2",
      ]);
      expect(result.code, result.stderr).toBe(1);
      expect(outcomes(result)).toMatchObject({ gateway: "done", "public-url": "failed" });
      expect(result.stderr).toContain(`reverse_proxy 127.0.0.1:${String(port)}`);
      expect((await fetch(`http://127.0.0.1:${String(port)}/v1/healthz`)).status).toBe(200);
      const report = result.json as Record<"operatorToken" | "joinToken", { secret: string }>;
      for (const { secret } of [report.operatorToken, report.joinToken]) {
        expect(secret).toMatch(/^slk_/);
        expect((result.stdout + result.stderr).split(secret)).toHaveLength(2);
        expect(await gatewayLog(env)).not.toContain(secret);
      }
    } finally {
      await env.cli(["--gateway", "daemon", "stop"]);
    }
  });
});
