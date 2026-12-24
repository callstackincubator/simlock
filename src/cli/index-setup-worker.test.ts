import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { FakeServiceManager } from "../ports/service/index.js";
import {
  BOOT_PLIST,
  HOME,
  LOGIN_PLIST,
  MAIN,
  type MacOptions,
  NODE,
  TestMac,
  USE,
} from "./test-setup.js";

const START = "When should Simlock start?";
const WRITE = "Write the new ANDROID_HOME into the service?";
const AGENTS: readonly ScriptedAnswer[] = [
  ["Where should your agents find Simlock?", "enter"],
  ["Also connect Simlock's MCP server to Claude Code?", "enter"],
];
const AS_WORKER = ["setup", "--as", "worker"];
const NEW_SHELL = { PATH: "/usr/bin:/shorter", ANDROID_HOME: "/sdk/new" };

interface Report {
  readonly steps: readonly { step: string; outcome: string; reason?: string }[];
}
const stepOf = (stdout: string, step: string) =>
  (JSON.parse(stdout) as Report).steps.find((entry) => entry.step === step);
const messageOf = (stderr: string): string =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}") as { error: { message: string } }).error
    .message;
/** why: the words of a screen, whatever rows and rails they were wrapped over. */
const wordsOf = (screen: string): string => screen.replaceAll(/\n│?/g, " ").replaceAll(/\s+/g, " ");

/** why: a worker with a service that has the old folder, met from a shell that has the new one. */
async function macWith(start: "login" | "boot", options: MacOptions = {}): Promise<TestMac> {
  const mac = await TestMac.create({
    shell: { PATH: "/usr/bin:/long", ANDROID_HOME: "/sdk/old" },
    ...options,
  });
  const installed = await mac.run([...AS_WORKER, `--start-at-${start}`]);
  expect(installed.code, installed.stderr).toBe(0);
  mac.shell = NEW_SHELL;
  return mac;
}

/** why: the skill is the one file a visit adds that no service step touches. */
async function serviceFiles(mac: TestMac): Promise<Record<string, string>> {
  const files = await mac.files();
  return Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith("SKILL.md")));
}

function refuseLoads(mac: TestMac, count: number): void {
  let loads = 0;
  mac.launchd.onLoad = () => {
    loads += 1;
    mac.launchd.refusesLoads = loads <= count;
  };
}

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("simlock setup when a service change fails", () => {
  it("leaves the service, its start and its values as they were and the worker running, for a load that fails and for a worker that does not start", async () => {
    for (const start of ["login", "boot"] as const) {
      for (const fault of ["load", "start"] as const) {
        // why: with the launcher a new folder of a LaunchDaemon loads nothing, so only its start can fail.
        const launcher = start === "login" || fault === "start";
        const mac = await macWith(start, { launcher });
        const label = `${start}, ${fault}`;
        const before = await serviceFiles(mac);
        if (fault === "load") refuseLoads(mac, 1);
        else mac.diesWith = "/sdk/new";

        const { code, terminal } = await mac.visit(
          ...(start === "boot" ? ([[WRITE, "y"]] as const) : []),
          [START, "enter"],
          ...AGENTS,
        );
        expect(code, terminal.screen).toBe(1);
        expect(terminal.unanswered, label).toEqual([]);
        expect(terminal.screen, label).toContain(" ERR  The service was not changed");
        expect(terminal.screen, label).toContain("iOS      ready");
        expect(terminal.screen, label).not.toContain("Simlock is ready.");
        expect(await serviceFiles(mac), label).toEqual(before);
        expect(await mac.running(), label).toBe(true);
        expect(mac.startedWith.at(-1), label).toBe("/sdk/old");
      }
    }
  });

  it("says that the service is gone and exits 1 when it cannot be put back, and a retry in the same visit installs it with the values it had", async () => {
    const visitOf = async (last: readonly ScriptedAnswer[]) => {
      const mac = await macWith("boot");
      mac.shell = { PATH: "/usr/bin:/shorter" };
      mac.launchd.onLoad = () => {
        mac.launchd.refusesLoads = true;
        mac.launchd.approved = false;
        mac.launchd.sudo = "refuses";
      };
      const terminal = new FakeTerminal([[USE, "enter"], [START, "1", "enter"], ...last]);
      let prompts = 0;
      mac.launchd.onPasswordPrompt = () => {
        prompts += 1;
        // why: putting the service back asks once, and the second is for the retry.
        if (prompts > 1) {
          mac.launchd.sudo = "accepts";
          mac.launchd.onLoad = () => (mac.launchd.refusesLoads = false);
        }
      };
      return { mac, visit: await mac.run(["setup"], terminal) };
    };

    const never = await visitOf([[START, "3", "enter"], ...AGENTS]);
    const { screen } = never.visit.terminal;
    expect(screen).toContain(" ERR  The service is gone");
    expect(wordsOf(screen)).toContain("To install it again: simlock daemon install --at-boot");
    expect(screen).not.toContain("was not changed");
    expect(screen).not.toContain("Simlock is ready.");
    expect(never.visit.code).toBe(1);
    expect(await never.mac.running()).toBe(true);

    const stopped = await visitOf([[START, "ctrl-c"]]);
    expect(stopped.visit.code).toBe(1);
    expect(stopped.visit.terminal.screen).toContain("Stopped. The service is not as it was.");

    const again = await visitOf([[START, "enter"], ...AGENTS]);
    expect(again.visit.terminal.screen).toContain("Simlock is ready.");
    expect(again.visit.code).toBe(0);
    expect(await again.mac.filesystem.exists(BOOT_PLIST)).toBe(true);
    expect(await again.mac.savedVariables()).toMatchObject({
      PATH: "/usr/bin:/long",
      ANDROID_HOME: "/sdk/old",
    });
  });

  it("stops at Ctrl-C while sudo asks, before any change, and draws nothing over the question", async () => {
    const mac = await macWith("login");
    mac.shell = { PATH: "/usr/bin" };
    mac.launchd.approved = false;
    const before = await serviceFiles(mac);
    const terminal = new FakeTerminal([
      [USE, "enter"],
      [START, "2", "enter"],
    ]);
    let starts = 0;
    // why: the wizard would report an assertion that fails in here as a step that failed.
    const screens: string[] = [];
    mac.launchd.onPasswordPrompt = () => {
      starts = mac.startedWith.length;
      screens.push(terminal.screen);
      mac.clock.advance(1_000);
      screens.push(terminal.screen);
      terminal.interrupt();
    };
    const { code } = await mac.run(["setup"], terminal);
    expect(screens).toHaveLength(2);
    expect(screens[1]).toBe(screens[0]);
    expect(code).toBe(130);
    expect(terminal.screen).toContain("Stopped. Nothing more was changed.");
    expect(await serviceFiles(mac)).toEqual(before);
    expect(mac.startedWith).toHaveLength(starts);
    expect(await mac.running()).toBe(true);
  });

  it("changes nothing for a lease that began while the password was typed", async () => {
    const mac = await macWith("login");
    mac.shell = { PATH: "/usr/bin" };
    mac.launchd.approved = false;
    const before = await serviceFiles(mac);
    mac.launchd.onPasswordPrompt = () => (mac.leases = [{ id: "lse_new" }]);
    const { terminal } = await mac.visit([START, "2", "enter"], [START, "enter"], ...AGENTS);
    expect(wordsOf(terminal.screen)).toContain("was not changed: it holds 1 lease: lse_new");
    expect(await serviceFiles(mac)).toEqual(before);
    expect(await mac.running()).toBe(true);
  });

  it("removes no service while an update runs, whose updater would start the worker again", async () => {
    const mac = await macWith("login");
    mac.shell = { PATH: "/usr/bin" };
    mac.updating = { to: "9.9.9" };
    const { terminal } = await mac.visit([START, "3", "enter"], [START, "enter"], ...AGENTS);
    expect(wordsOf(terminal.screen)).toContain("An update to 9.9.9 is running");
    expect(await mac.filesystem.exists(LOGIN_PLIST)).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("what simlock setup leaves alone", () => {
  it("does not restart a worker that is busy with anything, and names it", async () => {
    const waiting = [{ id: "req_1", stage: "starting" }];
    const device = { id: "dev_1", state: "reclaiming" };
    const cases: readonly (readonly [object, string | undefined])[] = [
      [{ leases: [{ id: "lse_1" }, { id: "lse_2" }] }, "it holds 2 leases: lse_1, lse_2"],
      [{ waiting }, "it still works on 1 request for a device"],
      [{ queueDepth: 1, physicalQueueDepth: 1 }, "it still works on 2 requests for a device"],
      [{ waiting: [], queueDepth: 1 }, "it still works on 1 request for a device"],
      [{ installs: [{}] }, "it installs a runtime or an image"],
      [{ devices: [device] }, "it cleans up a device or saves one as a baseline"],
      [{ daemon: { health: "running", update: { stage: "installing", to: "9.9.9" } } }, "9.9.9"],
      [{ daemon: { health: "starting", update: null } }, "it is starting"],
      [{ devices: [{ ...device, stalled: true }], waiting: [], queueDepth: 0 }, undefined],
      [{ gateway: { state: "refused", since: 1, reason: "HTTP 401" } }, undefined],
    ];
    for (const [status, reason] of cases) {
      const mac = await macWith("login");
      const label = JSON.stringify(status);
      mac.status = status;
      const before = await serviceFiles(mac);
      const starts = mac.startedWith.length;
      const { stdout } = await mac.run([...AS_WORKER, "--json"]);
      const machine = stepOf(stdout, "machine");
      if (reason === undefined) {
        expect(machine?.outcome, label).toBe("done");
        continue;
      }
      expect(machine?.outcome, label).toBe("skipped");
      expect(machine?.reason, label).toContain(reason);
      expect(await serviceFiles(mac), label).toEqual(before);
      expect(mac.startedWith, label).toHaveLength(starts);
    }
  });

  it("looks for a lease again right before it stops the worker", async () => {
    const mac = await macWith("login");
    mac.shell = { PATH: "/usr/bin" };
    let looks = 0;
    Object.defineProperty(mac, "leases", {
      get: () => {
        looks += 1;
        return looks === 1 ? [] : [{ id: "lse_late" }];
      },
    });
    const starts = mac.startedWith.length;
    const { stdout } = await mac.run([...AS_WORKER, "--json"]);
    expect(stepOf(stdout, "machine")).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("lse_late"),
    });
    expect(mac.startedWith).toHaveLength(starts);
  });

  it("waits for a restart that runs, and leaves the worker it brings alone when that one got a lease", async () => {
    for (const [label, argv, android] of [
      ["a new folder", AS_WORKER, "/sdk/new"],
      ["another start", [...AS_WORKER, "--start-at-boot"], "/sdk/old"],
      ["the same service", AS_WORKER, "/sdk/old"],
    ] as const) {
      const mac = await macWith("login");
      mac.shell = { PATH: "/usr/bin", ANDROID_HOME: android };
      const before = await serviceFiles(mac);
      let looks = 0;
      let stops = 0;
      mac.onStop = () => (stops += 1);
      mac.restarts = () => {
        looks += 1;
        if (looks === 3) mac.leases = [{ id: "lse_late" }];
        return looks < 3;
      };
      const { stderr, stdout } = await mac.run([...argv, "--json"]);
      expect(`${stdout}${stderr}`, label).toContain("lse_late");
      expect(stops, label).toBe(0);
      expect(await serviceFiles(mac), label).toEqual(before);
    }
  });

  it("keeps the Node and the copy of Simlock a service has when it writes a folder, and takes this command's for a service whose Node is gone", async () => {
    const mac = await macWith("login");
    mac.node = "/opt/other/node";
    mac.main = "/opt/other/dist/daemon/main.js";
    await mac.put(mac.node);
    await mac.put(mac.main);
    expect((await mac.run(AS_WORKER)).code).toBe(0);
    expect(await mac.manager.saved(mac.definition())).toMatchObject({
      command: NODE,
      args: [MAIN],
      environment: { ANDROID_HOME: "/sdk/new", PATH: "/usr/bin:/long" },
    });

    await mac.filesystem.rm(NODE);
    const { code, terminal } = await mac.visit([START, "enter"], ...AGENTS);
    expect(code, terminal.screen).toBe(0);
    expect(terminal.screen).toContain("Installing the service");
    expect(await mac.manager.state(mac.definition())).toMatchObject({ state: "installed" });
    expect(await mac.manager.saved(mac.definition())).toMatchObject({
      command: "/opt/other/node",
      environment: { PATH: "/usr/bin:/long" },
    });
  });

  it("with nobody at the screen leaves a login service and its folder, checks the machine, and says where to write it", async () => {
    const mac = await macWith("login");
    await mac.launchd.logOut();
    const before = await serviceFiles(mac);
    for (const flags of [[], ["--start-at-login"]]) {
      const { code, stdout } = await mac.run([...AS_WORKER, ...flags, "--user", "--json"]);
      expect(code, flags.join()).toBe(0);
      expect(stepOf(stdout, "machine")).toMatchObject({
        outcome: "skipped",
        reason: expect.stringMatching(/ANDROID_HOME is \/sdk\/old, not \/sdk\/new\. .*log in at/),
      });
      expect(JSON.parse(stdout)).toHaveProperty("machine.summary");
      expect(await serviceFiles(mac), flags.join()).toEqual(before);
    }
    const { code, terminal } = await mac.visit([START, "enter"], ...AGENTS);
    expect(code, terminal.screen).toBe(0);
    expect(terminal.asked[1]).not.toContain("no password needed");
    expect(terminal.asked[1]).toContain(
      "When you log in  needs you logged in at this Mac's screen",
    );
    expect(terminal.screen).not.toContain("Run from this shell");
    expect(await serviceFiles(mac)).toEqual(before);
  });

  it("asks nothing with --gateway, and --as worker is refused on a machine that runs only a gateway", async () => {
    const mac = await TestMac.create({ gatewayOnly: true, manager: new FakeServiceManager() });
    const terminal = new FakeTerminal();
    const bare = await mac.run(["--gateway", "setup"], terminal);
    expect(messageOf(bare.stderr)).toContain("asked Install only for this project");
    expect(terminal.screen).toBe("");
    const as = await mac.run(AS_WORKER, terminal);
    expect(as.code).toBe(2);
    expect(messageOf(as.stderr)).toContain("simlock --local setup");
  });
});

describe.skipIf(process.platform === "win32")("what the wizard tells a person", () => {
  it("says that it restarts a worker that runs, and only then", async () => {
    const mac = await TestMac.create();
    const first = await mac.visit([START, "enter"], ...AGENTS);
    expect(first.terminal.screen).toContain("Starting the worker");
    const second = await mac.visit([START, "enter"], ...AGENTS);
    expect(second.terminal.screen).toContain("Restarting the worker");
    mac.leases = [{ id: "lse_1" }];
    const busy = await mac.visit([START, "enter"], ...AGENTS);
    expect(busy.terminal.screen).not.toMatch(/tarting the worker/);
  });

  it("after a no to a new folder keeps the old one, also for another start, and says that the closing command would write it", async () => {
    for (const key of ["2", "1"]) {
      const mac = await macWith("boot");
      const { code, terminal } = await mac.visit([WRITE, "n"], [START, key, "enter"], ...AGENTS);
      expect(code, terminal.screen).toBe(0);
      expect(await mac.savedVariables(), key).toMatchObject({ ANDROID_HOME: "/sdk/old" });
      expect(wordsOf(terminal.screen), key).toContain(
        "Run from this shell, it also writes ANDROID_HOME /sdk/new into the service.",
      );
    }
    const mac = await macWith("boot");
    const yes = await mac.visit([WRITE, "y"], [START, "enter"], ...AGENTS);
    expect(yes.terminal.screen).not.toContain("Run from this shell");
  });

  it("explains the password once, and shows the whole reason of a refused start on a narrow terminal", async () => {
    const mac = await TestMac.create();
    mac.launchd.approved = false;
    const { terminal } = await mac.visit([START, "2", "enter"], ...AGENTS);
    expect(terminal.screen.split("Your password goes to macOS")).toHaveLength(2);

    for (const columns of [50, 30]) {
      const narrow = await TestMac.create();
      narrow.windowSettings = ["ios.simulator.headless", "android.emulator.headless"];
      const small = new FakeTerminal(
        [
          [USE, "enter"],
          [START, "down", "up", "ctrl-c"],
        ],
        { columns },
      );
      await narrow.run(["setup"], small);
      const [, asked = ""] = small.asked;
      // why: a setting's name that is wider than the line goes on in the next.
      expect(asked.replaceAll(/[\s│]/g, "")).toContain(
        "2.WhentheMacstarts,beforeloginneedsios.simulator.headlessandandroid.emulator.headlesstrue",
      );
      expect(asked).not.toContain("…");
      for (const row of asked.slice(asked.indexOf("◆")).split("\n"))
        expect(row.length, row).toBeLessThan(columns);
      expect(small.screen).not.toContain(START);
    }
  });

  it("shows a notice such as a missing admin token once, beside the rail and in words", async () => {
    const mac = await TestMac.create();
    mac.adminToken = "";
    const { stderr, terminal } = await mac.visit([START, "enter"], ...AGENTS);
    expect(wordsOf(terminal.screen).split("admin credential unavailable")).toHaveLength(2);
    expect(terminal.screen).not.toContain('{"notice"');
    expect(stderr).toBe("");
  });
});

describe("the file a service would record", () => {
  it("knows a copy in npm's npx cache by its folder", async () => {
    const { buildCliEnvironment } = await import("./index.js");
    const { realCliEnvironmentPorts } = await import("./test-index.js");
    const fromNpx = (mainPath: string) =>
      buildCliEnvironment(
        {
          ...realCliEnvironmentPorts(),
          service: {
            manager: new FakeServiceManager(),
            platform: "darwin",
            home: HOME,
            user: () => "me",
            root: join(HOME, ".simlock"),
            nodePath: NODE,
            mainPath,
          },
        },
        {},
      ).service?.fromNpx;
    const main = "node_modules/simlock/dist/daemon/main.js";
    expect(fromNpx(`/Users/me/.npm/_npx/3f9c/${main}`)).toBe(true);
    expect(fromNpx(`C:\\npm\\_npx\\3f9c\\${main.replaceAll("/", "\\")}`)).toBe(true);
    expect(fromNpx(`/opt/homebrew/lib/${main}`)).toBe(false);
    expect(fromNpx(`/work/my_npx_tools/${main}`)).toBe(false);
  });
});
