import { describe, expect, it } from "vitest";

import { FakeStdinLine, FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { ownFolder } from "./setup-copy.js";
import { GLOBAL, NpxMac, type NpxOptions } from "./test-setup-copy.js";
import { LOGIN_PLIST, USE } from "./test-setup.js";
import { TestOwnGateway } from "./test-setup-gateway.js";

const INSTALL = "Simlock is not installed on this machine. Install simlock 1.2.3 with npm i -g?";
const UPDATE =
  "Simlock 1.2.0 is installed on this machine. Update it to 1.2.3 with simlock update?";
const REST: readonly ScriptedAnswer[] = [
  [USE, "enter"],
  ["When should Simlock start?", "enter"],
  ["Where should your agents find Simlock?", "enter"],
  ["Also connect Simlock's MCP server to Claude Code?", "y"],
];
const BY_FLAGS = ["setup", "--install-cli", "--as", "worker", "--start-at-login", "--json"];

const errorOf = (stderr: string): { code: string; message: string } =>
  (
    JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}") as {
      error: { code: string; message: string };
    }
  ).error;
/** why: the words of a screen, whatever rows and rails they were wrapped over. */
const wordsOf = (screen: string): string => screen.replaceAll(/\n│?/g, " ").replaceAll(/\s+/g, " ");
const times = (text: string, part: string): number => text.split(part).length - 1;

const WINDOW = { columns: 80, rows: 24, colors: "truecolor" } as const;
const PIXELS = /[█▀▄]/;

/** why: a visit looked at every 50 ms, which counts how often the fleet fills the window; `act` runs at 200 ms. */
async function watched(
  npx: NpxMac,
  terminal: FakeTerminal,
  act?: () => void,
): Promise<{ code: number; plays: number }> {
  const { clock } = npx.mac;
  const run = npx.run([], terminal);
  let ended = false;
  let isFull = false;
  let plays = 0;
  void run.finally(() => (ended = true));
  await advanceUntil(
    clock,
    () => {
      const rows = terminal.screen.split("\n").filter((line) => PIXELS.test(line)).length;
      if (rows >= 20 && !isFull) plays += 1;
      isFull = rows >= 20;
      if (clock.now() === 200) act?.();
      return ended;
    },
    { withinMs: 90_000, stepMs: 50 },
  );
  return { code: (await run).code, plays };
}

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("npx simlock", () => {
  it("in a terminal installs the version npx ran and goes on in the installed copy: no question twice, one title, and a service and an MCP entry that do not name the npx cache", async () => {
    const npx = await NpxMac.create();
    const terminal = new FakeTerminal([[INSTALL, "enter"], ...REST]);
    const { code, stderr } = await npx.run([], terminal);

    expect({ code, stderr, unexpected: terminal.unexpected }).toEqual({
      code: 0,
      stderr: "",
      unexpected: undefined,
    });
    expect(terminal.unanswered).toEqual([]);
    expect(npx.npmRuns).toEqual(["i -g simlock@1.2.3"]);
    expect(npx.runs).toEqual(["setup"]);
    expect(times(terminal.screen, "simlock setup\n")).toBe(1);
    expect(terminal.screen).toContain("Simlock is ready.");
    expect(terminal.screen).toContain("    npx simlock setup --as worker --install-cli");
    expect(terminal).toMatchObject({ raw: false, cursorShown: true });

    const service = await npx.mac.filesystem.readFile(LOGIN_PLIST);
    expect(service).toContain(`${GLOBAL}/dist/daemon/main.js`);
    expect(service).not.toContain("_npx");
    expect(npx.mac.toolRuns).toEqual(["claude mcp add -s user simlock -- simlock mcp"]);
  });

  it("prints the usage text without a terminal, and so does a bare simlock that npx did not start", async () => {
    for (const [options, terminal] of [
      [{}, new FakeTerminal([], { interactive: false })],
      [{ from: GLOBAL, installed: "1.2.3", viaNpx: false }, new FakeTerminal()],
    ] as const) {
      const npx = await NpxMac.create(options);
      const { code, stdout } = await npx.run([], terminal);
      expect(code).toBe(0);
      expect(stdout).toMatch(/^Usage: simlock <command>/);
      expect(terminal.screen).toBe("");
      expect(npx.runs).toEqual([]);
    }
  });

  it("opens setup where it is when npx found the global copy, and installs one when npx found a project's own", async () => {
    const there = await NpxMac.create({ from: GLOBAL, installed: "1.2.3" });
    const first = new FakeTerminal(REST);
    expect((await there.run([], first)).code, first.screen).toBe(0);
    expect({ npm: there.npmRuns, runs: there.runs }).toEqual({ npm: [], runs: [] });
    expect(times(first.screen, "simlock setup\n")).toBe(1);

    const project = await NpxMac.create({ from: "/work/project/node_modules/simlock" });
    const second = new FakeTerminal([[INSTALL, "enter"], ...REST]);
    expect((await project.run([], second)).code, second.screen).toBe(0);
    expect(await project.mac.filesystem.readFile(LOGIN_PLIST)).toContain(GLOBAL);
  });

  it("uses a global copy of the same version or a newer one as it is, and updates an older one through simlock update after a yes", async () => {
    const rows = [
      { installed: "1.2.3", answers: REST, runs: ["setup"], after: "1.2.3" },
      { installed: "1.3.0", answers: REST, runs: ["setup"], after: "1.3.0" },
      {
        installed: "1.2.0",
        answers: [[UPDATE, "enter"], ...REST] as readonly ScriptedAnswer[],
        runs: ["update --version 1.2.3", "setup"],
        after: "1.2.3",
      },
    ];
    for (const { after, answers, installed, runs } of rows) {
      const npx = await NpxMac.create({ installed });
      const terminal = new FakeTerminal(answers);
      const { code, stdout } = await npx.run(["setup"], terminal);
      expect({ code, unexpected: terminal.unexpected }, installed).toEqual({
        code: 0,
        unexpected: undefined,
      });
      expect(npx.npmRuns, installed).toEqual([]);
      expect(npx.runs, installed).toEqual(runs);
      expect(await npx.version(), installed).toBe(after);
      expect(times(terminal.screen, "simlock setup\n"), installed).toBe(1);
      expect(stdout.includes("Simlock 1.3.0 is installed, which is newer than 1.2.3")).toBe(
        installed === "1.3.0",
      );
    }
  });

  it("changes nothing when the install is declined, stopped or fails, or npm's global folder is not the person's, which is told before any question", async () => {
    const rows: {
      name: string;
      keys?: string;
      code: number;
      says: string;
      options?: NpxOptions;
      change?: (npx: NpxMac) => Promise<void> | void;
    }[] = [
      { name: "declined", keys: "n", code: 1, says: "Nothing was changed. To install Simlock" },
      { name: "stopped", keys: "ctrl-c", code: 130, says: "Stopped. Nothing was changed." },
      {
        name: "failed",
        keys: "enter",
        code: 1,
        says: "npm error code E404 npm error 404 Not Found",
        change: (npx) => void (npx.installFails = "npm error code E404\nnpm error 404 Not Found"),
      },
      {
        name: "not writable",
        code: 1,
        says: "npm config set prefix ~/.npm-global",
        change: (npx) => npx.mac.filesystem.chmod("/opt/node/lib", 0o555),
      },
      {
        name: "commands not writable",
        code: 1,
        says: "global folder /opt/node/bin. Setup never runs npm with sudo",
        change: (npx) => npx.mac.filesystem.chmod("/opt/node/bin", 0o555),
      },
    ];
    for (const { change, code, keys, name, says } of rows) {
      const npx = await NpxMac.create();
      await npx.mac.filesystem.mkdirp("/opt/node/lib");
      await change?.(npx);
      const before = await npx.mac.files();
      const terminal = new FakeTerminal(keys === undefined ? [] : [[INSTALL, keys]]);
      const visit = await npx.run([], terminal);
      expect({ code: visit.code, unexpected: terminal.unexpected }, name).toEqual({
        code,
        unexpected: undefined,
      });
      expect(wordsOf(terminal.screen), name).toContain(says);
      expect(terminal.asked, name).toHaveLength(keys === undefined ? 0 : 1);
      expect(await npx.mac.files(), name).toEqual(before);
      expect(npx.runs, name).toEqual([]);
      expect(terminal, name).toMatchObject({ raw: false, cursorShown: true });
    }
  });

  it("opens with the fleet once, before the first question, whether npx installs, updates or finds the global copy, and never in both copies", async () => {
    const rows: [NpxOptions, readonly ScriptedAnswer[]][] = [
      [{}, [["Simlock is not installed", "enter"]]],
      [{ installed: "1.2.0" }, [["Simlock 1.2.0 is installed", "enter"]]],
      [{ installed: "1.2.3" }, []],
      [{ installed: "1.2.3", from: GLOBAL }, []],
    ];
    for (const [options, first] of rows) {
      const name = JSON.stringify(options);
      const npx = await NpxMac.create(options);
      const terminal = new FakeTerminal([...first, [USE, "ctrl-c"]], WINDOW);
      const { code, plays } = await watched(npx, terminal);
      expect({ code, unexpected: terminal.unexpected }, name).toEqual({
        code: 130,
        unexpected: undefined,
      });
      expect(plays, name).toBe(1);
      expect(terminal.unanswered, name).toEqual([]);
      expect(terminal.asked, name).toHaveLength(first.length + 1);
      expect(terminal.asked[0], name).toMatch(/ SIMLOCK {2}setup\n\n◆/);
      expect(times(terminal.screen, " SIMLOCK "), name).toBe(1);
      expect(terminal.screen, name).not.toContain("simlock setup\n");
    }
  });

  it("is skipped by a key that answers nothing before the install question, and ended by Ctrl-C with nothing changed", async () => {
    const skipping = await NpxMac.create();
    const terminal = new FakeTerminal([["Simlock is not installed", "n"]], WINDOW);
    const skipped = await watched(skipping, terminal, () => terminal.type("enter"));
    expect(skipped).toMatchObject({ code: 1, plays: 0 });
    expect(terminal.asked).toHaveLength(1);
    expect(skipping.npmRuns).toEqual([]);

    const stopping = await NpxMac.create();
    const before = await stopping.mac.files();
    const stopped = new FakeTerminal([], WINDOW);
    expect((await watched(stopping, stopped, () => stopped.interrupt())).code).toBe(130);
    expect(stopped.asked).toEqual([]);
    expect(stopped.screen).toContain("Stopped. Nothing was changed.");
    expect(stopped.screen).not.toMatch(PIXELS);
    expect(stopped).toMatchObject({ raw: false, cursorShown: true });
    expect(await stopping.mac.files()).toEqual(before);
    expect(stopping.runs).toEqual([]);
  });

  it("names another copy that is before npm's on PATH and what to do, does not say that none is installed, and connects MCP to the installed one by its path", async () => {
    const mcp = "claude mcp add -s user simlock -- /opt/node/bin/simlock mcp";
    const fresh = await NpxMac.create();
    const other = await fresh.putOther();
    const notice = `The simlock on your PATH is another copy, ${other}, and not the one in /opt/node/bin that setup uses. Put /opt/node/bin first on your PATH`;
    const question =
      "Another copy of Simlock is on your PATH. Install simlock 1.2.3 with npm i -g?";
    const terminal = new FakeTerminal([[question, "enter"], ...REST]);
    const { code } = await fresh.run([], terminal);
    expect({ code, unexpected: terminal.unexpected }).toEqual({ code: 0, unexpected: undefined });
    expect(wordsOf(terminal.screen)).toContain(notice);
    expect(terminal.screen).not.toContain("not installed");
    expect(fresh.mac.toolRuns).toEqual([mcp]);

    for (const options of [{}, { installed: "1.2.3" }, { installed: "1.2.3", from: GLOBAL }]) {
      const npx = await NpxMac.create(options);
      await npx.putOther();
      const visit = await npx.run([...BY_FLAGS, "--user", "--mcp"]);
      expect(visit.code, visit.stderr).toBe(0);
      expect(visit.stderr).toContain(notice);
      expect(npx.mac.toolRuns).toEqual([mcp]);
    }
    for (const from of [undefined, GLOBAL]) {
      const npx = await NpxMac.create({ installed: "1.2.3", ...(from && { from }) });
      await npx.putOther();
      expect((await npx.run([], new FakeTerminal(REST))).stdout).toContain(notice);
      expect(npx.mac.toolRuns).toEqual([mcp]);
    }
  });

  it("keeps the name alone in a project's shared .mcp.json, and tells what agents here start until PATH is put right", async () => {
    const shared = "claude mcp add -s project simlock -- simlock mcp";
    const flags = [...BY_FLAGS, "--project", "--tool", "claude-code", "--mcp"];
    const other = await NpxMac.create();
    const file = await other.putOther();
    const starts = `agents here start the other copy, ${file}, until /opt/node/bin is first on your PATH`;
    expect((await other.run(flags)).code).toBe(0);
    expect(other.installed?.stderr).toContain(starts);

    const none = await NpxMac.create();
    none.mac.shell = { PATH: "/usr/bin" };
    if (none.mac.copy !== undefined) none.mac.copy = { ...none.mac.copy, path: "/usr/bin" };
    expect((await none.run(flags)).code).toBe(0);
    expect(none.installed?.stderr).toContain(
      "agents here do not find it until /opt/node/bin is on your PATH",
    );

    const right = await NpxMac.create();
    expect((await right.run(flags)).code).toBe(0);
    expect(right.installed?.stderr).not.toContain(".mcp.json");

    const wizard = await NpxMac.create({ installed: "1.2.3" });
    await wizard.putOther();
    const terminal = new FakeTerminal([
      ...REST.slice(0, 2),
      ["Where should your agents find Simlock?", "2", "enter"],
      ["Also connect Simlock's MCP server to Claude Code?", "y"],
    ]);
    await wizard.mac.filesystem.mkdirp("/work/project/.claude");
    expect((await wizard.run([], terminal)).code, terminal.screen).toBe(0);
    expect(wordsOf(terminal.screen)).toContain(starts);
    for (const { mac } of [other, none, right, wizard]) expect(mac.toolRuns).toEqual([shared]);
  });

  it("fails when npm installs Simlock and makes no command, and says that it is installed and how to get the command", async () => {
    const says =
      "Simlock 1.2.3 is installed in /opt/node/lib/node_modules/simlock, but npm made no simlock command in /opt/node/bin, as when its setting bin-links is off. To make it, run npm i -g simlock --bin-links";
    const flags = await NpxMac.create();
    flags.binLinks = false;
    const { code, stderr } = await flags.run(BY_FLAGS);
    expect(code).toBe(1);
    expect(errorOf(stderr)).toMatchObject({ code: "SETUP_INSTALL_FAILED" });
    expect(errorOf(stderr).message).toContain(says);
    expect(flags.runs).toEqual([]);

    const wizard = await NpxMac.create();
    wizard.binLinks = false;
    const terminal = new FakeTerminal([[INSTALL, "enter"]]);
    expect((await wizard.run([], terminal)).code).toBe(1);
    expect(wordsOf(terminal.screen)).toContain(says);
    expect(terminal.screen).not.toContain("was not installed");
    expect(terminal.screen).not.toContain("To install Simlock yourself");
    expect(wizard.runs).toEqual([]);
  });

  it("goes on in a global copy that was there without a command, and tells that nobody finds it", async () => {
    for (const isOther of [false, true]) {
      const npx = await NpxMac.create({ installed: "1.2.3" });
      await npx.mac.filesystem.rm("/opt/node/bin/simlock");
      const other = isOther ? await npx.putOther() : "";
      const { code, stderr } = await npx.run(BY_FLAGS);
      expect(code).toBe(0);
      const finds = isOther ? `find the other copy, ${other}` : "do not find it";
      expect(stderr).toContain(
        `has no simlock command in /opt/node/bin, so your shell and your agents ${finds}. To make it, run npm i -g simlock --bin-links.`,
      );
      expect(npx.runs).toHaveLength(1);
    }
  });

  it("says that npm left a part when it failed and did not take it back, such as at its time limit", async () => {
    const npx = await NpxMac.create();
    npx.installFails = "npm did not finish within 10 minutes";
    npx.failsWithPart = true;
    const terminal = new FakeTerminal([[INSTALL, "enter"]]);
    expect((await npx.run([], terminal)).code).toBe(1);
    const says = `npm did not finish within 10 minutes. npm left a part of Simlock in ${GLOBAL}. To repair it: npm i -g simlock`;
    expect(wordsOf(terminal.screen)).toContain(says);
  });

  it("ends with the command for npx also after an update where only a gateway runs, which is then the daemon simlock reaches", async () => {
    const npx = await NpxMac.create();
    new TestOwnGateway(npx.mac);
    const { copy, main } = npx.mac;
    expect((await npx.run(["setup", "--install-cli", "--as", "gateway"])).code).toBe(0);
    // why: a later `npx simlock`, of a newer release than the copy that set the gateway up.
    Object.assign(npx.mac, { copy, main, fromNpx: true });
    await npx.mac.put(
      `${GLOBAL}/package.json`,
      JSON.stringify({ name: "simlock", version: "1.2.0" }),
    );
    const terminal = new FakeTerminal([
      [UPDATE, "y"],
      [USE, "enter"],
      ["When should", "enter"],
      ["Will other machines reach this gateway?", "n"],
      ["Make an operator token", "n"],
      ["Make a join token", "n"],
      ["Will agents on this machine lease devices too?", "n"],
    ]);
    const { code } = await npx.run([], terminal);
    expect({ code, unexpected: terminal.unexpected }, terminal.screen).toEqual({
      code: 0,
      unexpected: undefined,
    });
    expect(terminal.screen).toContain("    npx simlock setup --as gateway --install-cli");
  });

  it("ends npm for a Ctrl-C or a closed terminal while it works, says what is there then, and does not go on", async () => {
    for (const [leaves, says] of [
      ["all", "Stopped. Simlock is installed, and nothing was set up."],
      ["nothing", "Stopped. Simlock was not installed, and nothing was set up."],
      ["part", `Stopped. npm left a part of Simlock in ${GLOBAL}`],
    ] as const) {
      for (const how of ["Ctrl-C", "SIGHUP"]) {
        const npx = await NpxMac.create();
        const terminal = new FakeTerminal([[INSTALL, "enter"]]);
        npx.stopLeaves = leaves;
        npx.onInstall = () =>
          how === "Ctrl-C" ? terminal.interrupt() : void npx.mac.signals.emit(how);
        const { code, stderr } = await npx.run([], terminal);
        expect({ code, stderr }, `${how} ${leaves}`).toEqual({ code: 130, stderr: "" });
        expect(terminal.screen, how).toContain(says);
        expect(npx.runs).toEqual([]);
      }
    }
  });

  it("tells of an older copy that was not updated as such, names simlock update alone, and exits 130 for a Ctrl-C while the update waits", async () => {
    const failing = await NpxMac.create({ installed: "1.2.0" });
    failing.update = { code: 1, to: "1.2.0" };
    const failed = new FakeTerminal([[UPDATE, "enter"]]);
    expect((await failing.run([], failed)).code).toBe(1);
    expect(failed.screen).toContain("Simlock was not updated");
    expect(failed.screen).toContain("To update Simlock yourself: simlock update");

    const declining = new FakeTerminal([[UPDATE, "n"]]);
    expect((await (await NpxMac.create({ installed: "1.2.0" })).run([], declining)).code).toBe(1);
    for (const { screen } of [failed, declining]) {
      expect(screen).not.toContain("npm i -g");
      expect(screen).not.toContain("not installed");
    }

    const waiting = await NpxMac.create({ installed: "1.2.0" });
    waiting.update = { code: 0, to: "1.2.0" };
    waiting.onUpdate = () => void waiting.mac.signals.emit("SIGINT");
    const stopped = new FakeTerminal([[UPDATE, "enter"]]);
    expect((await waiting.run([], stopped)).code).toBe(130);
    expect(stopped.screen).toContain(
      "Stopped. Nothing was set up. An update that has begun goes on",
    );
    const byFlags = await waiting.run(BY_FLAGS);
    expect(byFlags.code).toBe(130);
    expect(byFlags.stderr).toContain("An update that has begun goes on");
    expect(waiting.runs.filter((run) => run.startsWith("setup"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("npx simlock setup --as", () => {
  it("needs --install-cli, names npm i -g simlock without it, and installs the agent skill as an npx copy always did", async () => {
    const npx = await NpxMac.create();
    new TestOwnGateway(npx.mac);
    const before = await npx.mac.files();
    const project = await NpxMac.create({ from: "/work/project/node_modules/simlock" });
    const untouched = await project.mac.files();
    const ofProject = await project.run(["setup", "--as", "worker"]);
    expect(ofProject.code).toBe(2);
    expect(errorOf(ofProject.stderr).message).toContain("belongs to a project");
    expect(await project.mac.files()).toEqual(untouched);
    const there = await NpxMac.create({ from: GLOBAL, installed: "1.2.3" });
    expect((await there.run(["setup", "--as", "worker"])).code).toBe(0);

    for (const as of ["worker", "gateway"]) {
      const { code, stderr } = await npx.run(["setup", "--as", as], new FakeTerminal());
      expect(code, as).toBe(2);
      expect(errorOf(stderr).message, as).toContain("npm i -g simlock");
      expect(await npx.mac.files(), as).toEqual(before);
    }
    expect((await npx.run(["setup", "--install-cli"])).code).toBe(2);
    expect((await npx.run(["setup", "--user", "--no-mcp"])).code).toBe(0);
    expect(npx.npmRuns).toEqual([]);
  });

  it("with --install-cli goes on in the installed copy with the same flags, and its report on stdout is alone and says what became of the copy", async () => {
    for (const [installed, outcome, runs] of [
      [undefined, "done", []],
      ["1.2.3", "unchanged", []],
      ["1.2.0", "done", ["update --version 1.2.3 > stderr"]],
    ] as const) {
      const npx = await NpxMac.create(installed === undefined ? {} : { installed });
      const { code, stdout } = await npx.run(BY_FLAGS);
      expect({ code, stdout }, installed).toEqual({ code: 0, stdout: "" });
      expect(npx.runs).toEqual([...runs, "setup --as worker --start-at-login --json"]);
      expect(JSON.parse(npx.installed?.stdout ?? "")).toMatchObject({
        as: "worker",
        steps: [
          { step: "install-cli", outcome },
          { step: "service", outcome: "done" },
          { step: "machine" },
          { step: "agents" },
        ],
      });
      expect(await npx.mac.filesystem.readFile(LOGIN_PLIST)).toContain(GLOBAL);

      npx.newShell();
      const again = await npx.mac.run(BY_FLAGS);
      expect(JSON.parse(again.stdout)).toMatchObject({
        steps: [{ step: "install-cli", outcome: "unchanged" }, { outcome: "unchanged" }, {}, {}],
      });
    }
  });

  it("ends npm for each signal, waits for it, and says on stderr what is there then", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      for (const [leaves, says] of [
        ["nothing", "Stopped. Simlock was not installed, and nothing was set up."],
        ["all", "Stopped. Simlock is installed, and nothing was set up."],
      ] as const) {
        const npx = await NpxMac.create();
        npx.stopLeaves = leaves;
        npx.onInstall = () => void npx.mac.signals.emit(signal);
        const { code, stderr, stdout } = await npx.run(BY_FLAGS);
        expect({ code, stdout }, signal).toEqual({ code: 130, stdout: "" });
        expect(stderr, signal).toContain("Stopping when the change under way has ended.");
        expect(stderr, signal).toContain(says);
        expect(npx.runs, signal).toEqual([]);
        expect(npx.mac.signals.listenerCount(signal)).toBe(0);
      }
    }
  });

  it("names a folder that holds as it is written on Windows, where npm puts the commands in the prefix", () => {
    expect(ownFolder({ homeDirectory: "C:\\Users\\me", hostPlatform: "win32" })).toBe(
      'run npm config set prefix "C:\\Users\\me\\.npm-global", and add C:\\Users\\me\\.npm-global to your PATH.',
    );
  });

  it("installs for a gateway too", async () => {
    const npx = await NpxMac.create();
    new TestOwnGateway(npx.mac);
    expect((await npx.run(["setup", "--install-cli", "--as", "gateway", "--json"])).code).toBe(0);
    expect(npx.runs).toEqual(["setup --as gateway --json"]);
    expect(JSON.parse(npx.installed?.stdout ?? "")).toMatchObject({
      as: "gateway",
      steps: expect.arrayContaining([{ step: "install-cli", outcome: "done" }]),
    });
  });

  it("exits 1 with npm's reason or the folder's, and an update that leaves the old version does not go on", async () => {
    const failing = await NpxMac.create();
    failing.installFails = "npm error code EACCES";
    const closed = await NpxMac.create();
    await closed.mac.filesystem.chmod("/opt/node/bin", 0o555);
    const waiting = await NpxMac.create({ installed: "1.2.0" });
    waiting.update = { code: 0, to: "1.2.0" };
    for (const [npx, says] of [
      [failing, "npm i -g simlock@1.2.3 failed: npm error code EACCES"],
      [closed, "Setup never runs npm with sudo"],
      [waiting, "Simlock 1.2.0 is still installed. Run simlock update"],
    ] as const) {
      const before = await npx.mac.files();
      const { code, stderr, stdout } = await npx.run(BY_FLAGS);
      expect({ code, stdout }, says).toEqual({ code: 1, stdout: "" });
      expect(errorOf(stderr).code, says).toBe("SETUP_INSTALL_FAILED");
      expect(errorOf(stderr).message).toContain(says);
      expect(await npx.mac.files(), says).toEqual(before);
      expect(
        npx.runs.filter((run) => run.includes("setup")),
        says,
      ).toEqual([]);
    }
  });

  it("leaves the join token on stdin for the installed copy, and refuses --token - there", async () => {
    const npx = await NpxMac.create();
    npx.mac.stdin = new FakeStdinLine("slk_join\n");
    npx.mac.gateways.set("wss://gateway.example.com", (token) => ({
      state: token === "slk_join" ? "connected" : "refused",
    }));
    const join = ["--join", "wss://gateway.example.com", "--join-token-file", "-"];
    const joined = await npx.run([...BY_FLAGS, ...join]);
    expect(joined.code, npx.installed?.stdout).toBe(0);
    expect(npx.mac.gatewayNow()).toBe("connected");
    expect(npx.runs.join(" ")).not.toContain("slk_join");

    const other = await NpxMac.create();
    other.mac.stdin = new FakeStdinLine("slk_admin\n");
    const refused = await other.run(["--token", "-", ...BY_FLAGS]);
    expect(refused.code, refused.stderr).toBe(2);
    expect(errorOf(refused.stderr).message).toContain("reads stdin itself");
    expect(other.npmRuns).toEqual([]);
  });

  it("tells when the folder of npm's commands is not on PATH", async () => {
    const npx = await NpxMac.create();
    const { copy } = npx.mac;
    if (copy === undefined) throw new Error("No copy");
    npx.mac.copy = { ...copy, path: "/usr/bin:/bin" };
    expect((await npx.run(BY_FLAGS)).stderr).toContain("/opt/node/bin is not on your PATH");
  });
});
