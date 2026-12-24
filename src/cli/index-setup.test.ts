import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { FakeServiceManager, SystemdServiceManager } from "../ports/service/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { BOOT_PLIST, HOME, LOGIN_PLIST, TestMac, USE } from "./test-setup.js";

const START = "When should Simlock start?";
const SCOPE = "Where should your agents find Simlock?";
const MCP = "Also connect Simlock's MCP server to Claude Code?";
const WRITE = "Write the new ANDROID_HOME into the service?";
const RESTARTED = "The worker was restarted, so it looks for its tools again";
const AGENTS: readonly ScriptedAnswer[] = [
  [SCOPE, "enter"],
  [MCP, "enter"],
];
const SKILL = join(HOME, ".claude", "skills", "simlock", "SKILL.md");
const AS_WORKER = ["setup", "--as", "worker"];

const steps = (stdout: string): Record<string, string> =>
  Object.fromEntries(
    (
      JSON.parse(stdout) as { steps: { step: string; outcome: string; reason?: string }[] }
    ).steps.map(({ outcome, reason, step }) => [
      step,
      reason === undefined ? outcome : `${outcome}: ${reason}`.replace(RESTARTED, "restarted"),
    ]),
  );

const messageOf = (stderr: string): string =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}") as { error: { message: string } }).error
    .message;

/** why: the command as the screen shows it, joined the way a shell joins its lines. */
function closingCommand(screen: string): string[] {
  const [, shown = ""] = screen.split("The same setup in a script\n");
  const [command = ""] = shown.split("It leaves a service");
  return command.trim().replaceAll("\\\n", " ").split(/\s+/).slice(1);
}

async function macWithBootService(launcher: boolean): Promise<TestMac> {
  const mac = await TestMac.create({ launcher, shell: { ANDROID_HOME: "/sdk/old" } });
  const installed = await mac.run([...AS_WORKER, "--start-at-boot"]);
  expect(installed.code, installed.stderr).toBe(0);
  mac.launchd.approved = false;
  return mac;
}

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("simlock setup in a terminal", () => {
  it("takes a Mac from nothing to ready: a plain title, the machine, the start before the agents, the install command for a missing iOS version, and a closing command that makes the same setup without a terminal", async () => {
    const mac = await TestMac.create();
    const { code, stderr, terminal } = await mac.visit([START, "enter"], ...AGENTS);

    expect({ code, stderr, unexpected: terminal.unexpected }).toEqual({
      code: 0,
      stderr: "",
      unexpected: undefined,
    });
    expect(terminal.unanswered).toEqual([]);
    expect(terminal.screen).toMatch(/^\nsimlock setup\n/);
    expect(terminal.screen).toContain("iOS      ready    no iOS version installed");
    expect(terminal.screen).toContain("Android  missing  No Android SDK found.");
    expect(terminal.screen).toContain("none yet: simlock component install ios latest");
    expect(terminal.screen).toContain("Simlock is ready.");
    expect(mac.launchd.isRunning("gui/501/com.callstack.simlock.worker")).toBe(true);
    expect(await mac.filesystem.exists(SKILL)).toBe(true);
    expect(terminal).toMatchObject({ raw: false, cursorShown: true });

    const command = closingCommand(terminal.screen);
    expect(command.join(" ")).toBe(
      "setup --as worker --start-at-login --user --tool claude-code --no-mcp",
    );
    const other = await TestMac.create();
    expect((await other.run(command)).code).toBe(0);
    expect(await other.files()).toEqual(await mac.files());

    const before = await mac.files();
    const again = await mac.run([...command, "--json"]);
    expect(steps(again.stdout)).toEqual({
      service: "unchanged",
      machine: "unchanged: restarted",
      agents: "unchanged",
    });
    expect(await mac.files()).toEqual(before);
  });

  it("installs no service for 'only when an agent needs it', and a second visit starts from that answer", async () => {
    const mac = await TestMac.create({ runtimes: ["26.5"] });
    const first = await mac.visit([START, "3", "enter"], ...AGENTS);
    expect(first.code, first.stderr).toBe(0);
    expect(first.terminal.screen).toContain("iOS 26.5 installed");
    expect(first.terminal.screen).not.toContain("component install");
    expect(await mac.savedVariables()).toBeUndefined();
    expect(closingCommand(first.terminal.screen).join(" ")).toBe(
      "setup --as worker --user --tool claude-code --no-mcp",
    );

    const before = await mac.files();
    expect(first.terminal.screen).toContain(
      "It leaves a service that is already there. To take one away: simlock daemon uninstall",
    );
    const second = await mac.visit([START, "enter"], ...AGENTS);
    expect(second.code, second.stderr).toBe(0);
    expect(await mac.files()).toEqual(before);
  });

  it("moves the service when another start is chosen, asks for the password to leave a start before login, and keeps an MCP connection as the present answer", async () => {
    const mac = await TestMac.create();
    await mac.put(join(HOME, ".claude.json"), '{"mcpServers":{"simlock":{}}}');
    mac.launchd.approved = false;
    let asked = 0;
    mac.launchd.onPasswordPrompt = () => {
      asked += 1;
      mac.launchd.sudo = "accepts";
    };
    const boot = await mac.visit([START, "down", "enter"], ...AGENTS);
    expect(boot.code, boot.terminal.screen).toBe(0);
    expect(boot.terminal.screen).toContain("With FileVault on");
    expect(closingCommand(boot.terminal.screen)).toEqual(
      expect.arrayContaining(["--start-at-boot", "--mcp"]),
    );
    expect(await mac.filesystem.exists(BOOT_PLIST)).toBe(true);
    expect(mac.toolRuns).toEqual([]);

    mac.launchd.approved = false;
    const login = await mac.visit([START, "1", "enter"], ...AGENTS);
    expect(login.code, login.terminal.screen).toBe(0);
    expect(asked).toBe(2);
    expect(await mac.filesystem.exists(BOOT_PLIST)).toBe(false);
    expect(await mac.filesystem.exists(LOGIN_PLIST)).toBe(true);

    const never = await mac.visit([START, "3", "enter"], ...AGENTS);
    expect(never.code, never.terminal.screen).toBe(0);
    expect(await mac.savedVariables()).toBeUndefined();
  });

  it("asks for the password at once, lets go of the terminal for it, and after a refusal, a timeout or a sudo that forgets leaves the worker and the service as they were and asks again", async () => {
    for (const sudo of ["refuses", "times-out", "forgets"] as const) {
      const mac = await TestMac.create();
      await mac.visit([START, "enter"], ...AGENTS);
      const before = await mac.files();
      mac.launchd.approved = false;
      mac.launchd.sudo = sudo;
      const held: boolean[] = [];
      const terminal = new FakeTerminal([
        [USE, "enter"],
        [START, "2", "enter"],
        [START, "enter"],
        ...AGENTS,
      ]);
      let startsAtPrompt = 0;
      mac.launchd.onPasswordPrompt = () => {
        held.push(terminal.raw);
        startsAtPrompt = mac.startedWith.length;
        terminal.type("1", "enter", "ctrl-c");
      };
      const { code } = await mac.run(["setup"], terminal);

      expect(terminal.screen, sudo).toContain(" ERR  The service was not changed");
      expect(held, sudo).toEqual([false]);
      expect({ code, left: terminal.unanswered }, sudo).toEqual({ code: 0, left: [] });
      expect(await mac.files(), sudo).toEqual(before);
      expect(mac.startedWith, sudo).toHaveLength(startsAtPrompt);
      expect(await mac.running(), sudo).toBe(true);
    }
  });

  it("shows a start this machine cannot give with the reason, does not let it be picked, and offers a start before login on macOS only", async () => {
    const ssh = await TestMac.create();
    ssh.launchd.atScreen = false;
    ssh.launchd.groups = "staff";
    ssh.launchd.approved = false;
    const refused = await ssh.visit([START, "1", "2", "up", "down", "enter"], ...AGENTS);
    expect(refused.terminal.screen).toContain("Only when an agent needs it");
    expect(refused.code, refused.terminal.screen).toBe(0);
    expect(await ssh.savedVariables()).toBeUndefined();

    const shown = async (mac: TestMac): Promise<string> => {
      const terminal = new FakeTerminal([
        [USE, "enter"],
        [START, "ctrl-c"],
      ]);
      await mac.run(["setup"], terminal);
      return terminal.asked.join("\n");
    };
    const screen = await shown(ssh);
    expect(screen).toContain("When you log in  needs you logged in at this Mac's screen");
    expect(screen).toContain("before login  needs an administrator account");

    const headless = await TestMac.create();
    headless.windowSettings = ["ios.simulator.headless"];
    expect(await shown(headless)).toContain("before login  needs ios.simulator.headless true");

    for (const manager of ["systemd", "task-scheduler"] as const) {
      const other = await TestMac.create({ manager: new FakeServiceManager({ manager }) });
      const choices = await shown(other);
      expect(choices, manager).toContain("1. When you log in");
      expect(choices, manager).toContain("2. Only when an agent needs it");
      expect(choices, manager).not.toContain("before login");
    }
  });

  it("writes a changed folder into a service that starts before login only after a yes, whether or not the write needs a password", async () => {
    for (const launcher of [true, false]) {
      const mac = await macWithBootService(launcher);
      mac.shell = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
      const before = await mac.files();
      let asked = 0;
      mac.launchd.onPasswordPrompt = () => {
        asked += 1;
      };

      const no = await mac.visit([WRITE, "n"], [START, "enter"], ...AGENTS);
      expect(no.code, no.terminal.screen).toBe(0);
      expect(no.terminal.screen.replaceAll("\n│ ", " ")).toContain(
        "ANDROID_HOME is /sdk/old, not /sdk/new",
      );
      const { [SKILL]: _skill, ...unchanged } = await mac.files();
      expect(unchanged).toEqual(before);
      expect(asked).toBe(0);

      const yes = await mac.visit([WRITE, "y"], [START, "enter"], ...AGENTS);
      expect(yes.code, yes.terminal.screen).toBe(0);
      expect(await mac.savedVariables()).toMatchObject({ ANDROID_HOME: "/sdk/new" });
      expect(mac.startedWith.at(-1)).toBe("/sdk/new");
      expect(asked).toBe(launcher ? 0 : 1);
    }
  });

  it("leaves the cursor shown and raw mode off after Ctrl-C at every question, and after an error", async () => {
    const answers: readonly ScriptedAnswer[] = [[WRITE, "y"], [START, "enter"], ...AGENTS];
    for (const [index, [question]] of answers.entries()) {
      const mac = await macWithBootService(true);
      mac.shell = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
      const visit = await mac.visit(...answers.slice(0, index), [question, "ctrl-c"]);
      expect(visit.code, question).toBe(130);
      expect(visit.terminal.unanswered, question).toEqual([]);
      expect(visit.terminal.screen, question).toContain("Stopped. Nothing more was changed.");
      expect(visit.terminal, question).toMatchObject({ raw: false, cursorShown: true });
      expect(await mac.filesystem.exists(SKILL), question).toBe(false);
    }

    const broken = await TestMac.create({
      manager: Object.assign(new FakeServiceManager(), {
        state: () => Promise.reject(new Error("launchctl is gone")),
      }),
    });
    const visit = await broken.visit();
    expect(visit.code).toBe(1);
    expect(messageOf(visit.stderr)).toBe("launchctl is gone");
    expect(visit.terminal).toMatchObject({ raw: false, cursorShown: true });
  });

  it("ends as stopped after a Ctrl-C while the agents are set up, which is let finish, whether that worked or not", async () => {
    for (const code of [0, 1]) {
      const mac = await TestMac.create();
      const terminal = new FakeTerminal([
        [USE, "enter"],
        [START, "enter"],
        [SCOPE, "enter"],
        [MCP, "y"],
      ]);
      mac.toolAnswer = { outcome: "exited", code, stderr: "boom" };
      mac.onTool = () => terminal.interrupt();
      expect((await mac.run(["setup"], terminal)).code).toBe(130);
      expect(await mac.filesystem.exists(SKILL)).toBe(true);
      expect(terminal.screen).toContain("Stopped. Nothing more was changed.");
      expect(terminal.screen).not.toMatch(/Simlock is (ready|set up)/);
      expect(terminal.screen.includes("The MCP server was not connected")).toBe(code === 1);
    }
  });

  it("closes the connection of a check that Ctrl-C ended, before the worker answers it", async () => {
    const mac = await TestMac.create();
    const terminal = new FakeTerminal([[USE, "enter"]]);
    let before = 0;
    mac.onDoctor = () => {
      before = mac.closed;
      queueMicrotask(() => terminal.interrupt());
      return new Promise(() => undefined);
    };
    expect((await mac.run(["setup"], terminal)).code).toBe(130);
    expect(mac.closed).toBe(before + 1);
  });

  it("draws every question on a terminal of a few columns", async () => {
    for (const columns of [4, 5, 8]) {
      for (const answers of [
        [
          ["", "1", "enter"],
          ["", "enter"],
          ["", "enter"],
          ["", "ctrl-c"],
        ],
        [
          ["", "2", "enter"],
          ["", ..."wss://gateway.example.com", "enter"],
          ["", ..."slk_secret", "ctrl-c"],
        ],
      ] as const satisfies readonly (readonly ScriptedAnswer[])[]) {
        const mac = await TestMac.create();
        const terminal = new FakeTerminal(answers, { columns });
        expect((await mac.run(["setup"], terminal)).code, String(columns)).toBe(130);
        expect(terminal.unanswered, String(columns)).toEqual([]);
      }
    }
  });

  it("goes on after a step that failed, says so with ERR, and exits 1", async () => {
    const mac = await TestMac.create();
    mac.toolAnswer = { outcome: "exited", code: 1, stderr: "boom" };
    const { code, terminal } = await mac.visit([START, "enter"], [SCOPE, "enter"], [MCP, "y"]);
    expect(code).toBe(1);
    expect(terminal.screen).toContain(" ERR  The MCP server was not connected");
    expect(terminal.screen).toContain("Simlock is set up, but not every step worked.");
  });
});

describe.skipIf(process.platform === "win32")("simlock setup without its questions", () => {
  it("asks nothing in the wizard's way for any flag it had, nor without a terminal", async () => {
    const had = [
      ["--user"],
      ["--project"],
      ["--tool", "claude-code"],
      ["--mcp"],
      ["--no-mcp"],
      ["--json"],
    ];
    for (const flags of had) {
      const [inTerminal, piped] = await Promise.all(
        [new FakeTerminal(), undefined].map(async (terminal) => {
          const mac = await TestMac.create();
          const argv = ["setup", "--user", "--no-mcp", ...flags].filter(
            (flag) => !(flags[0] === "--project" && flag === "--user"),
          );
          const { code, stderr, stdout } = await mac.run(
            flags[0] === "--mcp" ? ["setup", "--user", "--mcp"] : argv,
            terminal,
          );
          return { code, stderr, stdout, files: await mac.files(), screen: terminal?.screen };
        }),
      );
      expect(inTerminal, flags.join(" ")).toEqual({ ...piped, screen: "" });
      expect(inTerminal?.stdout, flags.join(" ")).toContain("machine");
      expect(inTerminal?.code, flags.join(" ")).toBe(0);
    }
    const mac = await TestMac.create();
    const bare = await mac.run(["setup"], new FakeTerminal([], { interactive: false }));
    // why: the question it had is asked through the prompt it had, which this Mac refuses to answer.
    expect(messageOf(bare.stderr)).toContain("asked Install only for this project");
  });

  it("does only what the flags name: a service for a start flag, a skill for an agent flag, and neither without one", async () => {
    const plain = await TestMac.create();
    const none = await plain.run([...AS_WORKER, "--json"], new FakeTerminal());
    expect(JSON.parse(none.stdout)).toEqual({
      as: "worker",
      steps: [
        { step: "service", outcome: "skipped" },
        { step: "machine", outcome: "done" },
        { step: "agents", outcome: "skipped" },
      ],
    });
    expect(none.code).toBe(0);
    expect(await plain.savedVariables()).toBeUndefined();
    expect(await plain.filesystem.exists(SKILL)).toBe(false);

    const both = await TestMac.create();
    const full = await both.run([
      ...AS_WORKER,
      "--start-at-login",
      "--user",
      "--tool",
      "claude-code",
      "--json",
    ]);
    expect(full.code, full.stderr).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual({
      as: "worker",
      steps: [
        { step: "service", outcome: "done" },
        { step: "machine", outcome: "done" },
        { step: "agents", outcome: "done" },
      ],
      scope: "user",
      tools: [
        {
          tool: "claude-code",
          skill: { status: "wrote", path: join(HOME, ".claude", "skills", "simlock") },
        },
      ],
      machine: {
        summary: "ios ok, android missing: android-sdk",
        findings: [expect.objectContaining({ prerequisite: "android-sdk" })],
      },
    });
    expect(await both.filesystem.exists(LOGIN_PLIST)).toBe(true);
    expect(await both.filesystem.exists(SKILL)).toBe(true);

    const text = await both.run([...AS_WORKER, "--start-at-login"]);
    expect(text.stdout).toBe(
      "service      unchanged\n" +
        "machine      unchanged  ios ok, android missing: android-sdk. The worker was restarted, so it looks for its tools again\n" +
        "agents       skipped\n" +
        "No ios version is installed: simlock component install ios latest\n",
    );
  });

  it("finds an SDK that came after the worker started, and has a changed folder in the service before the worker starts again", async () => {
    const bare = await TestMac.create();
    await bare.run(AS_WORKER);
    await bare.filesystem.mkdirp(join(HOME, "Library", "Android", "sdk"));
    const found = await bare.run(AS_WORKER);
    expect(found.stdout).toContain("ios ok, android ok");

    const service = await TestMac.create();
    await service.run([...AS_WORKER, "--start-at-login"]);
    const [plist, saved] = [
      await service.filesystem.readFile(LOGIN_PLIST),
      await service.savedVariables(),
    ];
    service.shell = { PATH: "/other/bin", ANDROID_HOME: "/sdk/new", JAVA_HOME: "/jdk" };
    const starts = service.startedWith.length;
    const changed = await service.run([...AS_WORKER, "--json"]);
    expect(steps(changed.stdout)).toEqual({
      service: "skipped",
      machine: "done: restarted",
      agents: "skipped",
    });
    expect(new Set(service.startedWith.slice(starts))).toEqual(new Set(["/sdk/new"]));
    expect(await service.savedVariables()).toEqual({
      ...saved,
      ANDROID_HOME: "/sdk/new",
      JAVA_HOME: "/jdk",
    });
    expect(await service.filesystem.readFile(LOGIN_PLIST)).toBe(plist);
  });

  it("leaves the saved folders and PATH as they are for a shell that lacks them, has another PATH, or names a folder that is not there", async () => {
    const mac = await TestMac.create({ shell: { ANDROID_HOME: "/sdk/old", JAVA_HOME: "/jdk" } });
    await mac.run([...AS_WORKER, "--start-at-login"]);
    const before = await mac.files();
    for (const shell of [
      { PATH: "/other/bin" },
      { PATH: "/usr/bin", ANDROID_HOME: "/sdk/gone", JAVA_HOME: "" },
      { PATH: "/usr/bin", ANDROID_HOME: "/sdk/old/" },
    ]) {
      mac.shell = shell;
      const { code, stdout } = await mac.run([...AS_WORKER, "--start-at-login", "--json"]);
      expect(code).toBe(0);
      expect(steps(stdout)).toMatchObject({
        service: "unchanged",
        machine: "unchanged: restarted",
      });
      expect(await mac.files()).toEqual(before);
    }
    mac.shell = { PATH: "/other/bin" };
    const moved = await mac.run([...AS_WORKER, "--start-at-boot"]);
    expect(moved.code, moved.stderr).toBe(0);
    expect(await mac.savedVariables()).toMatchObject({
      PATH: "/usr/bin",
      ANDROID_HOME: "/sdk/old",
      JAVA_HOME: "/jdk",
    });
  });

  it("neither restarts a worker that holds a lease nor writes its service, says its answer may be old, and refuses a new start before any change", async () => {
    const mac = await TestMac.create({ shell: { ANDROID_HOME: "/sdk/old" } });
    await mac.run([...AS_WORKER, "--start-at-login"]);
    mac.shell = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
    mac.leases = [{ id: "lse_9f2c" }];
    const before = await mac.files();
    const starts = mac.startedWith.length;

    const flags = await mac.run([...AS_WORKER, "--start-at-login", "--json"]);
    expect(flags.code).toBe(0);
    expect(steps(flags.stdout).machine).toMatch(
      /^skipped: The worker was not restarted, so its answer may be old: it holds 1 lease: lse_9f2c\..*\/sdk\/old/,
    );
    const other = await mac.run([...AS_WORKER, "--start-at-boot", "--user"]);
    expect(other.code).toBe(1);
    expect(messageOf(other.stderr)).toContain("lse_9f2c");
    expect(await mac.files()).toEqual(before);

    const asked = await mac.visit([START, "2", "3", "enter"], ...AGENTS);
    expect(asked.code, asked.terminal.screen).toBe(0);
    expect(asked.terminal.screen).toContain("its answer may be old");
    const { [SKILL]: _skill, ...unchanged } = await mac.files();
    expect(unchanged).toEqual(before);
    expect(mac.startedWith).toHaveLength(starts);
  });

  it("reports the old folder of a service that starts before login and asks for no password, and writes it with --start-at-boot", async () => {
    for (const launcher of [true, false]) {
      const mac = await macWithBootService(launcher);
      mac.shell = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
      mac.launchd.onPasswordPrompt = () => expect.unreachable("sudo asked for a password");
      const before = await mac.files();
      const left = await mac.run([...AS_WORKER, "--json"]);
      expect(left.code).toBe(0);
      expect(steps(left.stdout).machine).toContain("ANDROID_HOME is /sdk/old, not /sdk/new");
      expect(await mac.files()).toEqual(before);

      mac.launchd.approved = true;
      const written = await mac.run([...AS_WORKER, "--start-at-boot", "--json"]);
      expect(steps(written.stdout)).toMatchObject({ service: "done: restarted", machine: "done" });
      expect(await mac.savedVariables()).toMatchObject({ ANDROID_HOME: "/sdk/new" });
      expect(mac.startedWith.at(-1)).toBe("/sdk/new");
    }
  });

  it("exits 1 before any change when --start-at-boot, or leaving it, finds no approval for sudo -n, and needs none when nothing changes", async () => {
    const mac = await TestMac.create();
    mac.launchd.approved = false;
    mac.launchd.onPasswordPrompt = () => expect.unreachable("sudo asked for a password");
    const before = await mac.files();
    const refused = await mac.run([...AS_WORKER, "--start-at-boot", "--user"]);
    expect(refused.code).toBe(1);
    expect(messageOf(refused.stderr)).toContain("sudo -v");
    expect(await mac.files()).toEqual(before);
    expect(await mac.running()).toBe(false);

    const boot = await macWithBootService(true);
    boot.launchd.onPasswordPrompt = () => expect.unreachable("sudo asked for a password");
    const kept = await boot.files();
    const same = await boot.run([...AS_WORKER, "--start-at-boot", "--json"]);
    expect(steps(same.stdout)).toMatchObject({ service: "unchanged" });
    expect((await boot.run([...AS_WORKER, "--start-at-login"])).code).toBe(1);
    expect(await boot.files()).toEqual(kept);
  });

  it("exits 2, names the flag and leaves nothing behind for a missing or wrong value", async () => {
    const wrong: readonly (readonly [readonly string[], string])[] = [
      [["--as"], "--as"],
      [["--as", "gateways"], "--as"],
      [["--as", "worker", "--as", "worker"], "--as"],
      [["--start-at-login"], "--start-at-login"],
      [["--start-at-boot", "--user"], "--start-at-boot"],
      [["--as", "worker", "--start-at-login", "--start-at-boot"], "--start-at-boot"],
      [["--as", "worker", "--start-at-login", "--tool", "cursor"], "--tool"],
      [["--as", "worker", "--start-at-login", "--tool"], "--tool"],
      [["--as", "worker", "--start-at-login", "--join", "wss://x"], "--join"],
    ];
    for (const [flags, flag] of wrong) {
      const mac = await TestMac.create();
      const before = await mac.files();
      const { code, stderr, stdout } = await mac.run(["setup", ...flags], new FakeTerminal());
      expect({ code, stdout }, flags.join(" ")).toEqual({ code: 2, stdout: "" });
      expect(messageOf(stderr), flags.join(" ")).toContain(flag);
      expect(await mac.files(), flags.join(" ")).toEqual(before);
    }
    const login = await (await TestMac.create()).run(["setup", "--start-at-login"]);
    expect(messageOf(login.stderr)).toBe(
      "--start-at-login needs --as worker, gateway or gateway+worker",
    );
    const linux = await TestMac.create({ manager: new FakeServiceManager({ manager: "systemd" }) });
    const boot = await linux.run([...AS_WORKER, "--start-at-boot"]);
    expect(boot.code).toBe(2);
    expect(messageOf(boot.stderr)).toBe("--start-at-boot is supported on macOS only");
  });

  it("exits 1 for a failed step, still runs the others, and leaves the worker running", async () => {
    const mac = await TestMac.create();
    mac.launchd.refusesLoads = true;
    const { code, stdout } = await mac.run([...AS_WORKER, "--start-at-login", "--user", "--json"]);
    expect(code).toBe(1);
    expect(steps(stdout)).toMatchObject({
      service: expect.stringMatching(/^failed: launchctl bootstrap/),
      agents: "done",
    });
    expect(await mac.filesystem.exists(SKILL)).toBe(true);
    expect(await mac.running()).toBe(true);
  });

  it("refuses a copy in npm's npx cache for the wizard and --as, and still installs the skill from one", async () => {
    const npx = await TestMac.create({ fromNpx: true });
    const before = await npx.files();
    for (const argv of [["setup"], AS_WORKER]) {
      const { code, stderr } = await npx.run(argv, new FakeTerminal());
      expect(code, argv.join(" ")).toBe(2);
      expect(messageOf(stderr), argv.join(" ")).toContain("npm i -g simlock");
      expect(await npx.files(), argv.join(" ")).toEqual(before);
    }
    expect((await npx.run(["setup", "--user", "--no-mcp"], new FakeTerminal())).code).toBe(0);
  });

  it("prints the linger command on Linux and does not run it", async () => {
    const filesystem = new MemoryFilesystem();
    const ok = { code: 0, stdout: "", stderr: "" };
    const runner = new ScriptedProcessRunner([
      {
        match: { command: "systemctl", args: ["--user", "show-environment"] },
        result: ok,
      },
    ]);
    const real = new SystemdServiceManager({ filesystem, runner, clock: new FakeClock(0) });
    expect(await real.startChoices()).toEqual({ atLogin: {} });

    const mac = await TestMac.create({ manager: new FakeServiceManager({ manager: "systemd" }) });
    const { code, stdout } = await mac.run([...AS_WORKER, "--start-at-login"]);
    expect(code).toBe(0);
    expect(stdout).toContain("loginctl enable-linger me");
  });
});
