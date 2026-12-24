import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { type MacOptions, TestMac, USE, type Visit } from "./test-setup.js";
import { TestOwnGateway } from "./test-setup-gateway.js";

const START = "When should Simlock start?";
const IOS = "Which iOS versions should your agents get?";
const ANDROID = "Which Android versions should your agents get?";
const NEWEST = "Install the newest iOS version?";
const BEFORE: readonly ScriptedAnswer[] = [
  [START, "enter"],
  ["Where should your agents find Simlock?", "enter"],
  ["Also connect Simlock's MCP server to Claude Code?", "enter"],
];
const AS_WORKER = ["setup", "--as", "worker"];
const GIB = 1024 ** 3;

type Offers = TestMac["offers"];
type Offer = Offers[number];
type Row = readonly [version: string, gib: number, state?: "installed" | "estimated"];

function offer(
  platform: "ios" | "android",
  rows: readonly Row[],
  { free = 200, id = "disk1", notices = [] as string[] } = {},
): Offer {
  return {
    platform,
    notices,
    disk: { id, freeBytes: free * GIB, keepFreeBytes: 10 * GIB },
    versions: rows.map(([version, gib, state]) => ({
      version,
      installBytes: gib * GIB,
      estimated: state === "estimated",
      installed: state === "installed",
      fits: true,
    })),
  };
}

const nothing = (
  platform: "ios" | "android",
  code: NonNullable<Offer["unavailable"]>["code"],
  reason: string,
): Offer => ({ platform, notices: [], versions: [], unavailable: { code, reason } });

const IOS_ROWS: readonly Row[] = [
  ["27.2", 7.8],
  ["27.0", 7.5],
  ["18.5", 8.3],
];
const ANDROID_ROWS: readonly Row[] = [
  ["37.0", 9.8],
  ["36", 7.4],
];

/** why: a Mac with both platforms ready, so only the versions are left to choose. */
async function macWith(offers: Offers, options: MacOptions = {}): Promise<TestMac> {
  const mac = await TestMac.create({ shell: { ANDROID_HOME: "/sdk/new" }, ...options });
  mac.offers = offers;
  return mac;
}

interface Report {
  readonly steps: readonly {
    readonly step: string;
    readonly outcome: string;
    readonly platform?: string;
    readonly version?: string;
    readonly reason?: string;
  }[];
}
/** why: parses the whole of stdout, so a second object or any other line on it fails the test. */
const reportOf = ({ stdout }: Visit): Report => JSON.parse(stdout) as Report;
const installsOf = (visit: Visit) =>
  reportOf(visit)
    .steps.filter(({ step }) => step === "install")
    .map(({ outcome, platform, version }) => `${String(platform)} ${String(version)} ${outcome}`);
const reasonsOf = (visit: Visit): string =>
  reportOf(visit)
    .steps.map(({ reason }) => reason ?? "")
    .join("\n");
const wordsOf = (screen: string): string => screen.replaceAll(/\n│?/g, " ").replaceAll(/\s+/g, " ");
const install = (...names: readonly string[]) => names.flatMap((name) => ["--install", name]);

/** why: what the worker's status says of a version it works on. */
const working = (
  platform: "ios" | "android",
  component: string,
  state: "downloading" | "waiting" = "downloading",
) => ({ installs: [{ platform, component, state, since: 0, waiters: 0 }] });

/** why: the last two connections of a visit are the list's and the installs'. */
async function connectionsOf(visit: (mac: TestMac) => Promise<Visit>): Promise<number> {
  const mac = await macWith([offer("ios", IOS_ROWS)]);
  expect((await visit(mac)).code).toBe(0);
  expect(mac.installs).toHaveLength(1);
  return mac.connections;
}

/** why: a download that never ends by itself. */
const forever = () => new Promise<undefined>(() => undefined);

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("simlock setup offers versions in a terminal", () => {
  it("lets several versions of each platform be chosen with the newest ticked, asks everything before the first download, installs iOS and Android side by side, and names each version in a closing command that sets up the same", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS), offer("android", ANDROID_ROWS)]);
    const terminal = new FakeTerminal([
      [USE, "enter"],
      ...BEFORE,
      [IOS, "down", "down", " ", "enter"],
      [ANDROID, " ", "down", " ", "enter"],
    ]);
    const askedAt: number[] = [];
    let together = 0;
    let most = 0;
    mac.onInstall = async () => {
      askedAt.push(terminal.asked.length);
      together += 1;
      most = Math.max(most, together);
      await new Promise((resolve) => setImmediate(resolve));
      together -= 1;
    };
    const { code } = await mac.run(["setup"], terminal);
    expect({ code, unexpected: terminal.unexpected }, terminal.screen).toEqual({
      code: 0,
      unexpected: undefined,
    });
    const first = terminal.asked.find((screen) => screen.includes(IOS)) ?? "";
    expect(first).toContain("› [x] iOS 27.2  7.8 GiB");
    expect(first).toContain("  [ ] iOS 18.5  8.3 GiB");
    expect(first).toContain("1 chosen, 7.8 GiB. Leaves 192.2 GiB free");
    expect(terminal.screen).toContain("iOS 27.2, iOS 18.5");
    expect([...mac.installs].sort()).toEqual(["android 36", "ios 18.5", "ios 27.2"]);
    expect(most).toBe(2);
    expect(new Set(askedAt)).toEqual(new Set([terminal.asked.length]));
    expect(terminal.screen).toContain("iOS       27.2, 18.5");

    const [, shown = ""] = terminal.screen.split("The same setup in a script\n");
    const command = shown.trim().replaceAll("\\\n", " ").split(/\s+/).slice(1);
    expect(command.join(" ")).toContain(
      "--install ios:27.2 --install ios:18.5 --install android:36",
    );
    const other = await macWith(mac.offers);
    expect((await other.run(command)).code).toBe(0);
    expect(other.installs).toEqual(expect.arrayContaining(mac.installs));
  });

  it("shows an installed version that Space does not change, and then ticks nothing by itself", async () => {
    const mac = await macWith([
      offer("ios", [
        ["27.2", 7.8],
        ["27.0", 7.5, "installed"],
      ]),
    ]);
    const { code, terminal } = await mac.visit(...BEFORE, [IOS, "down", " ", "enter"]);
    expect(code, terminal.screen).toBe(0);
    expect(terminal.asked.at(-1)).toContain("[ ] iOS 27.2");
    expect(terminal.asked.at(-1)).toContain("[•] iOS 27.0  installed");
    expect(mac.installs).toEqual([]);
    expect(terminal.screen).not.toContain("--install");

    const older = await macWith([offer("ios", IOS_ROWS)], { runtimes: ["17.5"] });
    const again = await older.visit(...BEFORE, [IOS, "enter"]);
    expect(again.code, again.terminal.screen).toBe(0);
    expect(older.installs).toEqual([]);
  });

  it("takes no iOS and Android choice that fits apart and not together on one disk, and takes it on two", async () => {
    const answers: readonly ScriptedAnswer[] = [
      ...BEFORE,
      [IOS, "enter"],
      [ANDROID, " ", "enter", " ", "enter"],
    ];
    const on = (id: string) => [
      offer("ios", [["27.2", 8]], { free: 25 }),
      offer("android", [["36", 8]], { free: 25, id }),
    ];
    const shared = await macWith(on("disk1"));
    const terminal = new FakeTerminal([[USE, "enter"], ...answers]);
    const written: string[] = [];
    const one = await shared.run(["setup"], terminal);
    written.push(terminal.received);
    expect(one.code, terminal.screen).toBe(0);
    expect(shared.installs).toEqual(["ios 27.2"]);
    expect(wordsOf(written.join())).toContain(
      "1 chosen, 8.0 GiB beside 8.0 GiB for iOS, is too much: 25.0 GiB is free",
    );

    const apart = await macWith(on("disk2"));
    const two = await apart.visit(...BEFORE, [IOS, "enter"], [ANDROID, "enter"]);
    expect(two.code, two.terminal.screen).toBe(0);
    expect(apart.installs).toEqual(["ios 27.2", "android 36"]);
  });

  it("with no list asks yes or no for the newest iOS version, says that its size is an estimate, and gives the command for Android", async () => {
    const offers = [
      offer("ios", [["latest", 10, "estimated"]]),
      nothing("android", "list-unreadable", "Google's list could not be read."),
    ];
    const mac = await macWith(offers);
    const { code, terminal } = await mac.visit(...BEFORE, [NEWEST, "enter"]);
    expect(code, terminal.screen).toBe(0);
    expect(terminal.asked.at(-1)).toContain("It needs about 10.0 GiB.");
    expect(terminal.screen).toContain("To install one later: simlock component install android 36");
    expect(mac.installs).toEqual(["ios latest"]);
    expect(terminal.screen).toContain("--install ios:latest");

    const full = await macWith([offer("ios", [["latest", 10, "estimated"]], { free: 15 })]);
    const none = await full.visit(...BEFORE);
    expect(none.code, none.terminal.screen).toBe(0);
    expect(wordsOf(none.terminal.screen)).toContain("the disk has no room for it");
    expect(full.installs).toEqual([]);
  });

  it("says a license that is not accepted, and the command for it, before the first question about versions", async () => {
    const reason =
      "The Android SDK license is not accepted. Accept it with `sdkmanager --licenses`.";
    for (const android of [
      nothing("android", "license-not-accepted", reason),
      offer("android", ANDROID_ROWS, { notices: [reason] }),
    ]) {
      const mac = await macWith([offer("ios", IOS_ROWS), android]);
      const { terminal } = await mac.visit(...BEFORE, [IOS, " ", "enter"], [ANDROID, " ", "enter"]);
      const asked = terminal.asked.find((screen) => screen.includes(IOS)) ?? "";
      expect(wordsOf(asked)).toContain("Accept it with `sdkmanager --licenses`");
      expect(mac.toolRuns).toEqual([]);
      expect(mac.installs).toEqual([]);
    }
  });

  it("asks nothing and still ends well when downloads are off, and does not repeat what is missing", async () => {
    const off = "Downloads are disabled by configuration.";
    const mac = await macWith([
      nothing("ios", "downloads-disabled", off),
      nothing("android", "downloads-disabled", off),
    ]);
    const visit = await mac.visit(...BEFORE);
    expect(visit.code, visit.terminal.screen).toBe(0);
    expect(visit.terminal.screen).toContain(`No iOS and Android version to choose now. ${off}`);

    const bare = await macWith([nothing("android", "tools-missing", "No SDK. Set ANDROID_HOME.")], {
      shell: {},
    });
    const { code, terminal } = await bare.visit(...BEFORE);
    expect(code, terminal.screen).toBe(0);
    expect(terminal.screen).toContain("No Android version to choose now. Its tools are missing.");
    expect(terminal.screen).not.toContain("No SDK.");
  });

  it("with a worker of an older release says which side to update, keeps the other steps and exits 1", async () => {
    const mac = await macWith([]);
    mac.listFails = new SimlockError("UNKNOWN_REQUEST", "protocol", "Unknown request type", {});
    const { code, terminal } = await mac.visit(...BEFORE);
    expect(code).toBe(1);
    expect(wordsOf(terminal.screen)).toContain(
      "The worker that runs is an older release of Simlock. When nobody uses it, run simlock daemon stop",
    );
    expect(terminal.screen).toContain("--start-at-login");
    expect(await mac.running()).toBe(true);
  });

  it("goes on after an install that fails, names it with its command and exits 1", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS), offer("android", ANDROID_ROWS)]);
    mac.onInstall = async (name) => {
      if (name === "ios 27.2") throw new Error("Apple refused\u001b[2J it");
    };
    const { code, terminal } = await mac.visit(
      ...BEFORE,
      [IOS, "down", " ", "enter"],
      [ANDROID, "enter"],
    );
    expect(code).toBe(1);
    expect([...mac.installs].sort()).toEqual(["android 37.0", "ios 27.0", "ios 27.2"]);
    expect(terminal.screen).toContain(" ERR  iOS 27.2 was not installed");
    expect(terminal.received).not.toContain("\u001b[2J");
    expect(wordsOf(terminal.screen)).toContain("To try again: simlock component install ios 27.2");
    expect(terminal.screen).toContain("Simlock is set up, but not every step worked.");
  });

  it("at Ctrl-C, SIGTERM or a closed terminal ends the wait, says what the worker may go on with, how to follow it and what was not begun, and leaves the rest set up", async () => {
    for (const how of ["ctrl-c", "SIGTERM", "SIGHUP"] as const) {
      const mac = await macWith([offer("ios", IOS_ROWS), offer("android", ANDROID_ROWS)]);
      const terminal = new FakeTerminal([
        [USE, "enter"],
        ...BEFORE,
        [IOS, "down", " ", "enter"],
        [ANDROID, "enter"],
      ]);
      mac.onInstall = async (name) => {
        if (name === "android 37.0") {
          setImmediate(() => (how === "ctrl-c" ? terminal.interrupt() : mac.signals.emit(how)));
        }
        return forever();
      };
      const { code } = await mac.run(["setup"], terminal);
      expect(code, terminal.screen).toBe(130);
      const words = wordsOf(terminal.screen);
      expect(words, how).toContain(
        "The worker may go on with iOS 27.2, Android 37.0. To follow it: simlock status. To see whether it is there: simlock component list",
      );
      expect(words, how).toContain(
        "iOS 27.0 was not begun. To install it: simlock component install ios 27.0",
      );
      expect(words, how).toContain("Stopped. Everything else is set up.");
      expect(mac.installs, how).not.toContain("ios 27.0");
      expect(await mac.savedVariables(), how).toBeDefined();
      expect(terminal, how).toMatchObject({ raw: false, cursorShown: true });
    }
  });

  it("at Ctrl-C while the worker still looks for the version says that it may go on with it", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS)]);
    const terminal = new FakeTerminal([[USE, "enter"], ...BEFORE, [IOS, "down", " ", "enter"]]);
    mac.onLookup = async () => {
      setImmediate(() => terminal.interrupt());
      return forever();
    };
    expect((await mac.run(["setup"], terminal)).code, terminal.screen).toBe(130);
    const words = wordsOf(terminal.screen);
    expect(words).toContain("The worker may go on with iOS 27.2. To follow it: simlock status");
    expect(words).toContain("iOS 27.0 was not begun.");
    expect(words).not.toContain("iOS 27.2 was not begun");
  });

  it("shows a version that is being installed as such, ticks it in place of the newest, and counts no more space for it", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS, { free: 11 })]);
    mac.status = working("ios", "27.0");
    const terminal = new FakeTerminal([[USE, "enter"], ...BEFORE, [IOS, "enter"]]);
    const { code } = await mac.run(["setup"], terminal);
    expect(code, terminal.screen).toBe(0);
    const asked = terminal.asked.find((screen) => screen.includes(IOS)) ?? "";
    expect(asked).toContain("[ ] iOS 27.2  7.8 GiB");
    expect(asked).toContain("[x] iOS 27.0  being installed now");
    expect(asked).toContain("1 chosen. Leaves 11.0 GiB free");
    expect(mac.installs).toEqual(["ios 27.0"]);
    expect(terminal.screen).toContain("--install ios:27.0");

    const noList = await macWith([offer("ios", [["latest", 10, "estimated"]], { free: 11 })]);
    noList.status = working("ios", "latest");
    const newest = new FakeTerminal([[USE, "enter"], ...BEFORE, [NEWEST, "enter"]]);
    expect((await noList.run(["setup"], newest)).code, newest.screen).toBe(0);
    expect(newest.received).toContain("It is being installed now.");
    expect(noList.installs).toEqual(["ios latest"]);
  });

  it("at Ctrl-C while the worker never answers lets go of the connection for the list and for the installs, and begins nothing", async () => {
    const answers: readonly ScriptedAnswer[] = [[USE, "enter"], ...BEFORE, [IOS, "enter"]];
    const last = await connectionsOf((mac) => mac.run(["setup"], new FakeTerminal(answers)));
    for (const [silentAt, said] of [
      [last - 1, "Stopped. Nothing more was changed."],
      [last, "iOS 27.2 was not begun. To install it: simlock component install ios 27.2"],
    ] as const) {
      const mac = await macWith([offer("ios", IOS_ROWS)]);
      const terminal = new FakeTerminal(answers);
      mac.silentAt = silentAt;
      mac.onSilence = () => setImmediate(() => terminal.interrupt());
      expect((await mac.run(["setup"], terminal)).code, said + terminal.screen).toBe(130);
      expect(wordsOf(terminal.screen)).toContain(said);
      expect(mac, said).toMatchObject({ unanswered: 0, installs: [] });
    }
  });

  it("asks a worker beside a gateway too, and a gateway alone not", async () => {
    const mac = await macWith([offer("ios", [["27.2", 8]])]);
    new TestOwnGateway(mac);
    const until: readonly ScriptedAnswer[] = [
      [START, "enter"],
      ["Will other machines reach this gateway?", "n"],
      ["Make an operator token", "n"],
      ["Make a join token", "n"],
    ];
    const agents: ScriptedAnswer = ["Will agents on this machine lease devices too?", "n"];
    const alone = await mac.run(
      ["setup"],
      new FakeTerminal([[USE, "3", "enter"], ...until, agents]),
    );
    expect(alone.code, alone.terminal.screen).toBe(0);
    expect(mac.installs).toEqual([]);

    const terminal = new FakeTerminal([[USE, "4", "enter"], ...until, agents, [IOS, "enter"]]);
    const both = await mac.run(["setup"], terminal);
    expect(both.code, terminal.screen).toBe(0);
    expect(mac.installs).toEqual(["ios 27.2"]);
    expect(terminal.screen).toContain("--install ios:27.2");
  });

  it("fits more versions than rows into a small window without colours, and scrolls to the last", async () => {
    const rows = Array.from({ length: 12 }, (_, index): Row => [`${String(30 - index)}.0`, 1]);
    const mac = await macWith([offer("ios", rows)]);
    const terminal = new FakeTerminal(
      [[USE, "enter"], ...BEFORE, [IOS, ...rows.map(() => "down"), " ", "enter"]],
      { columns: 64, rows: 12 },
    );
    const { code } = await mac.run(["setup"], terminal);
    expect(code, terminal.screen).toBe(0);
    const asked = terminal.asked.at(-1) ?? "";
    const question = asked.slice(asked.lastIndexOf("◆"));
    expect(question.trimEnd().split("\n").length).toBeLessThan(12);
    expect(question).toContain("more below");
    expect(mac.installs).toEqual(["ios 30.0", "ios 19.0"]);
    // eslint-disable-next-line no-control-regex -- why: a colour is a control sequence.
    expect(terminal.received).not.toMatch(/\u001b\[[0-9;]*m/);
  });
});

describe.skipIf(process.platform === "win32")("simlock setup --install", () => {
  it("installs the named versions last, each once, with one JSON object on stdout and the progress on stderr, and changes nothing for one that is there", async () => {
    const mac = await macWith([
      offer("ios", [...IOS_ROWS, ["18.4", 8, "installed"]], { free: 30 }),
      offer("android", ANDROID_ROWS, { id: "disk2" }),
    ]);
    const names = ["ios:latest", "ios:18.4", "android:36", "ios:latest"];
    const visit = await mac.run([...AS_WORKER, ...install(...names), "--json"]);
    expect(visit.code, visit.stdout).toBe(0);
    expect(installsOf(visit)).toEqual(["ios 27.2 done", "ios 18.4 unchanged", "android 36 done"]);
    expect(reportOf(visit).steps.at(-1)?.step).toBe("install");
    expect(mac.installs).toEqual(["ios latest", "android 36"]);
    expect(visit.stderr).toContain('{"platform":"ios","version":"latest","stage":"downloading"}');

    mac.onInstall = async () => "there";
    expect(installsOf(await mac.run([...AS_WORKER, ...install("ios:17.5"), "--json"]))).toEqual([
      "ios 17.5 unchanged",
    ]);
  });

  it("refuses a missing or unknown version form and a use without a worker with exit 2 before anything changes", async () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [[...AS_WORKER, ...install("ios")], "--install takes <platform>:<version>"],
      [[...AS_WORKER, ...install("ios:")], "--install takes <platform>:<version>"],
      [[...AS_WORKER, ...install("ios:-x")], "--install takes <platform>:<version>"],
      [[...AS_WORKER, ...install("tvos:18")], "--install takes <platform>:<version>"],
      [[...AS_WORKER, ...install("ios:18.5", "android:latest")], "Android has no latest"],
      [[...AS_WORKER, "--install"], "--install takes <platform>:<version>"],
      [[...AS_WORKER, "--install", "--json"], "--install takes <platform>:<version>"],
      [["setup", "--as", "gateway", ...install("ios:18.5")], "--install needs --as worker"],
      [["setup", "--user", ...install("ios:18.5")], "--install needs --as worker"],
    ];
    const mac = await macWith([offer("ios", IOS_ROWS)]);
    const before = await mac.files();
    for (const [argv, message] of cases) {
      const { code, stderr } = await mac.run(argv);
      expect(code, argv.join(" ")).toBe(2);
      expect(stderr, argv.join(" ")).toContain(message);
    }
    expect(await mac.files()).toEqual(before);
    expect(mac.startedWith).toEqual([]);
    expect((await mac.run([...AS_WORKER, ...install("ios:18.5")])).code).toBe(0);
  });

  it("exits 1 before any download when the versions of both platforms do not fit together, with the other steps done, and installs them when each has its own disk", async () => {
    const on = (id: string) => [
      offer("ios", [["27.2", 8]], { free: 25 }),
      offer("android", [["36", 8]], { free: 25, id }),
    ];
    const argv = [...AS_WORKER, "--start-at-login", ...install("ios:27.2", "android:36"), "--json"];
    const mac = await macWith(on("disk1"));
    const visit = await mac.run(argv);
    expect(visit.code).toBe(1);
    expect(mac.installs).toEqual([]);
    expect(installsOf(visit)).toEqual(["ios 27.2 failed", "android 36 failed"]);
    expect(reasonsOf(visit)).toContain(
      "they need 16.0 GiB (iOS 8.0 GiB, Android 8.0 GiB), and 10.0 GiB must stay free (diskPressure.freeBytesThreshold), but only 25.0 GiB is free.",
    );
    expect(await mac.savedVariables()).toBeDefined();

    const apart = await macWith(on("disk2"));
    expect((await apart.run(argv)).code).toBe(0);
  });

  it("counts a version named twice once, and one with no size not, and one that is there needs no room", async () => {
    const free = 19;
    const mac = await macWith([
      offer(
        "ios",
        [
          ["27.2", 8],
          ["18.5", 8, "installed"],
        ],
        { free },
      ),
      {
        ...nothing("android", "list-unreadable", "No answer."),
        disk: { id: "disk1", freeBytes: free * GIB, keepFreeBytes: 10 * GIB },
        unavailable: { code: "list-unreadable", reason: "No answer.", installBytes: 11 * GIB },
      },
    ]);
    const same = await mac.run([
      ...AS_WORKER,
      ...install("ios:latest", "ios:27.2", "ios:18.5", "ios:17.5"),
      "--json",
    ]);
    expect(same.code, same.stdout).toBe(0);

    const byName = await mac.run([...AS_WORKER, ...install("android:36"), "--json"]);
    expect(byName.code).toBe(1);
    expect(reasonsOf(byName)).toContain("they need about 11.0 GiB");
  });

  it("counts no more space for a version the worker downloads already, and does for one that still waits", async () => {
    const argv = [...AS_WORKER, ...install("ios:27.2"), "--json"];
    for (const named of ["27.2", "27", "latest"]) {
      const mac = await macWith([offer("ios", IOS_ROWS, { free: 11 })]);
      mac.status = working("ios", named);
      const visit = await mac.run(argv);
      expect(visit.code, named + visit.stdout).toBe(0);
      expect(mac.installs, named).toEqual(["ios 27.2"]);
    }
    for (const status of [working("ios", "27.2", "waiting"), working("android", "27.2")]) {
      const mac = await macWith([offer("ios", IOS_ROWS, { free: 11 })]);
      mac.status = status;
      expect((await mac.run(argv)).code).toBe(1);
      expect(mac.installs).toEqual([]);
    }
  });

  it("counts a bare iOS major with the largest size of its releases, takes it as there when its newest one is, and keeps the name for the worker", async () => {
    const android = offer("android", [["36", 8]], { free: 26 });
    const rows: readonly Row[] = [
      ["26.5", 7],
      ["26.4", 9],
      ["18.5", 1],
    ];
    const argv = [...AS_WORKER, ...install("android:36", "ios:26"), "--json"];
    const mac = await macWith([offer("ios", rows, { free: 26 }), android]);
    const visit = await mac.run(argv);
    expect(visit.code).toBe(1);
    expect(mac.installs).toEqual([]);
    expect(reasonsOf(visit)).toContain("they need 17.0 GiB (iOS 9.0 GiB, Android 8.0 GiB)");

    const roomy = await macWith([offer("ios", rows), offer("android", [["36", 8]])]);
    expect((await roomy.run(argv)).code).toBe(0);
    expect([...roomy.installs].sort()).toEqual(["android 36", "ios 26"]);

    const there = await macWith([
      offer("ios", [
        ["26.5", 7, "installed"],
        ["26.4", 9],
      ]),
      android,
    ]);
    expect(installsOf(await there.run(argv))).toEqual(["android 36 done", "ios 26.5 unchanged"]);
  });

  it("counts a bare iOS major and a release of it named together once, with the larger size, in either order", async () => {
    const rows: readonly Row[] = [
      ["26.4", 7],
      ["26.2", 9],
    ];
    for (const names of [
      ["ios:26", "ios:26.4"],
      ["ios:26.4", "ios:26"],
    ]) {
      const visit = await (
        await macWith([offer("ios", rows, { free: 18 })])
      ).run([...AS_WORKER, ...install(...names), "--json"]);
      expect(visit.code, names.join()).toBe(1);
      expect(reasonsOf(visit), names.join()).toContain("they need 9.0 GiB");
    }
  });

  it("with no list counts an Android emulator image by any name with the estimate, and a container image not", async () => {
    const offers: Offers = [
      offer("ios", [["27.2", 8]], { free: 19 }),
      {
        ...nothing("android", "list-unreadable", "No answer."),
        disk: { id: "disk1", freeBytes: 19 * GIB, keepFreeBytes: 10 * GIB },
        unavailable: { code: "list-unreadable", reason: "No answer.", installBytes: 11 * GIB },
      },
    ];
    const argv = (name: string) => [...AS_WORKER, ...install(name, "ios:27.2"), "--json"];
    for (const name of ["36", "37.0", "36-ext19", "Baklava"]) {
      const full = await macWith(offers);
      const refused = await full.run(argv(`android:${name}`));
      expect(refused.code, name).toBe(1);
      expect(full.installs, name).toEqual([]);
      expect(reasonsOf(refused), name).toContain("they need about 19.0 GiB");
    }
    const mac = await macWith(offers);
    const visit = await mac.run(argv("android:redroid-36"));
    expect(visit.code, visit.stdout).toBe(0);
    expect([...mac.installs].sort()).toEqual(["android redroid-36", "ios 27.2"]);
  });

  it("with no list counts any iOS version by name with the estimate, and a major that has a release here not", async () => {
    const offers = [
      offer("ios", [["latest", 10, "estimated"]], { free: 26 }),
      offer("android", [["36", 8]], { free: 26 }),
    ];
    for (const name of ["ios:26", "ios:26.4"]) {
      const mac = await macWith(offers);
      const visit = await mac.run([...AS_WORKER, ...install(name, "android:36"), "--json"]);
      expect(visit.code, name).toBe(1);
      expect(mac.installs, name).toEqual([]);
      expect(reasonsOf(visit), name).toContain("they need about 18.0 GiB");
    }
    const mac = await macWith(offers, { runtimes: ["26.4"] });
    expect((await mac.run([...AS_WORKER, ...install("ios:26", "android:36")])).code).toBe(0);
  });

  it("with downloads off takes a version that is there as unchanged, and tells the worker's own refusal for another", async () => {
    const mac = await macWith([nothing("ios", "downloads-disabled", "Off.")], {
      runtimes: ["18.5"],
    });
    mac.onInstall = async () => {
      throw new Error("Downloads are disabled by configuration");
    };
    const visit = await mac.run([...AS_WORKER, ...install("ios:18.5", "ios:27.2"), "--json"]);
    expect(visit.code).toBe(1);
    expect(installsOf(visit)).toEqual(["ios 18.5 unchanged", "ios 27.2 failed"]);
    expect(reasonsOf(visit)).toContain("Downloads are disabled by configuration.");
  });

  it("downloads nothing with a worker of an older release, and says which side to update", async () => {
    const mac = await macWith([]);
    mac.listFails = new SimlockError("UNKNOWN_REQUEST", "protocol", "Unknown request type", {});
    const visit = await mac.run([...AS_WORKER, ...install("ios:27.2"), "--json"]);
    expect(visit.code).toBe(1);
    expect(mac.installs).toEqual([]);
    expect(reasonsOf(visit)).toContain("The worker that runs is an older release of Simlock.");
  });

  it("goes on after an install that fails, names it with its command and exits 1", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS), offer("android", ANDROID_ROWS)]);
    mac.onInstall = async (name) => {
      if (name === "ios 18.5") throw new Error("Apple refused it");
    };
    const { code, stdout } = await mac.run([
      ...AS_WORKER,
      ...install("ios:18.5", "ios:27.2", "android:36"),
    ]);
    expect(code).toBe(1);
    expect(stdout).toContain(
      "install      failed     ios 18.5. Apple refused it. To try again: simlock component install ios 18.5\n",
    );
    expect(stdout).toContain("install      done       ios 27.2\n");
    expect(stdout).toContain("install      done       android 36\n");
    expect(stdout).not.toContain("No ios version is installed");
  });

  it("stopped while the worker still looks for the version tells that the worker may go on with it", async () => {
    const mac = await macWith([offer("ios", IOS_ROWS)]);
    mac.onLookup = async () => {
      setImmediate(() => mac.signals.emit("SIGINT"));
      return forever();
    };
    const visit = await mac.run([...AS_WORKER, ...install("ios:27.2"), "--json"]);
    expect(visit.code).toBe(130);
    expect(reasonsOf(visit)).toContain(
      "the worker may go on with it. To follow it: simlock status",
    );
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"])(
    "%s while the worker never answers ends the wait for the list and for the installs, and reports them as not begun",
    async (signal) => {
      const argv = [...AS_WORKER, ...install("ios:27.2"), "--json"];
      const last = await connectionsOf((mac) => mac.run(argv));
      for (const silentAt of [last - 1, last]) {
        const mac = await macWith([offer("ios", IOS_ROWS)]);
        mac.silentAt = silentAt;
        mac.onSilence = () => setImmediate(() => mac.signals.emit(signal));
        const visit = await mac.run(argv);
        expect(visit.code, visit.stdout + visit.stderr).toBe(130);
        expect(installsOf(visit)).toEqual(["ios 27.2 skipped"]);
        expect(reasonsOf(visit)).toContain("Setup was stopped before it began.");
        expect(mac).toMatchObject({ unanswered: 0, installs: [] });
      }
    },
  );

  it("stopped by a signal prints the one report, with a new token in it and what the worker may go on with, and exits 130", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const mac = await macWith([offer("ios", IOS_ROWS)]);
      new TestOwnGateway(mac);
      mac.onInstall = async () => {
        setImmediate(() => mac.signals.emit(signal));
        return forever();
      };
      const visit = await mac.run([
        "setup",
        "--as",
        "gateway+worker",
        "--new-join-token",
        "mini-2",
        ...install("ios:27.2", "ios:18.5"),
        "--json",
      ]);
      expect(visit.code, visit.stdout + visit.stderr).toBe(130);
      expect(reportOf(visit)).toHaveProperty("joinToken.secret");
      expect(installsOf(visit)).toEqual(["ios 27.2 skipped", "ios 18.5 skipped"]);
      expect(reasonsOf(visit)).toMatch(
        /the worker may go on with it\. To follow it: simlock .*status\. To see whether it is there: simlock .*component list/,
      );
      expect(reasonsOf(visit)).toMatch(/before it began\. .* component install ios 18\.5/);
      expect(mac.installs).toEqual(["ios 27.2"]);
    }
  });
});
