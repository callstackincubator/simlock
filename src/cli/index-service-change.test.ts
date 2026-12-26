// why: a change of a macOS service that fails must end with the old service, or say exactly what is
// left. Both are looked at after every step that can fail, from what the files, launchd and the
// worker hold, never from what the command meant to do.
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { FakeServiceManager } from "../ports/service/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { BOOT_PLIST, HOME, LOGIN_PLIST, stopAtSilence, TestMac, USE } from "./test-setup.js";

type Step =
  | "approval"
  | "values"
  | "plist"
  | "load"
  | "load hangs"
  | "start"
  | "start hangs"
  | "remove";

/** why: one change of the service, and every step of it that can fail: with the launcher the values are a file of the user's own, without it they are in the plist. */
interface Way {
  readonly from: "none" | "login" | "boot";
  readonly to: "login" | "boot" | "never";
  readonly launcher: readonly Step[];
  readonly plain: readonly Step[];
}

interface Case extends Pick<Way, "from" | "to"> {
  readonly launcher: boolean;
  readonly step: Step;
  /** why: whether the approval of `sudo` is gone from the moment the step fails. */
  readonly gone: boolean;
}

const NAME = "com.callstack.simlock.worker";
const JOBS = { login: `gui/501/${NAME}`, boot: `system/${NAME}.u501` } as const;
const PLISTS = { login: LOGIN_PLIST, boot: BOOT_PLIST } as const;
const SERVICE_FILE = `${HOME}/.simlock/service/service.json`;
const OLD = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/old" };
const NEW = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
const NEW_JOB: readonly Step[] = ["plist", "load", "load hangs", "start", "start hangs"];
const WAYS: readonly Way[] = [
  { from: "none", to: "login", launcher: ["values", ...NEW_JOB], plain: NEW_JOB },
  { from: "login", to: "login", launcher: ["values", ...NEW_JOB], plain: NEW_JOB },
  { from: "login", to: "never", launcher: ["remove"], plain: ["remove"] },
  {
    from: "none",
    to: "boot",
    launcher: ["approval", "values", ...NEW_JOB],
    plain: ["approval", ...NEW_JOB],
  },
  {
    from: "login",
    to: "boot",
    launcher: ["approval", "values", ...NEW_JOB],
    plain: ["approval", ...NEW_JOB],
  },
  {
    from: "boot",
    to: "login",
    launcher: ["approval", "values", ...NEW_JOB],
    plain: ["approval", ...NEW_JOB],
  },
  // why: with the launcher this job stays loaded and its plist stays, so root has nothing to do.
  {
    from: "boot",
    to: "boot",
    launcher: ["values", "start", "start hangs"],
    plain: ["approval", ...NEW_JOB],
  },
  { from: "boot", to: "never", launcher: ["approval", "remove"], plain: ["approval", "remove"] },
];

const CASES: readonly Case[] = WAYS.flatMap(({ from, to, ...steps }) =>
  [true, false].flatMap((launcher) =>
    (launcher ? steps.launcher : steps.plain).flatMap((step) => {
      const sudo = from === "boot" || to === "boot" ? [false, true] : [false];
      return sudo
        .filter((gone) => gone || step !== "approval")
        .map((gone) => ({ from, gone, launcher, step, to }));
    }),
  ),
);

const labelOf = ({ from, gone, launcher, step, to }: Case): string =>
  `${from} to ${to}, ${step} fails, ${launcher ? "launcher" : "no launcher"}, sudo ${gone ? "gone" : "approved"}`;

const valueIn = (text: string | undefined): string | undefined =>
  /\/sdk\/(old|new)/.exec(text ?? "")?.[1];

/** why: what a person would find: which file is there with which values, whether launchd has its job, and the values of the worker that runs from it. */
async function serviceOf(mac: TestMac, kind: "login" | "boot"): Promise<string> {
  const files = await mac.files();
  const plist = files[PLISTS[kind]];
  const loaded = mac.launchd.isLoaded(JOBS[kind]);
  if (plist === undefined && !loaded) return "none";
  const values = plist?.includes("simlock-daemon") === true ? files[SERVICE_FILE] : plist;
  const runs = mac.launchd.environmentOf(JOBS[kind])?.ANDROID_HOME;
  return [
    plist === undefined ? "no file" : `${valueIn(values) ?? "broken"} file`,
    ...(loaded ? ["loaded"] : []),
    ...(runs === undefined ? [] : [`runs ${String(valueIn(runs))}`]),
  ].join(", ");
}

const BACK = "old file, loaded, runs old";

/** why: without `sudo`, what only root can undo stays: the service before login as it is left, by the step that failed. Every other combination ends with the old service. "broken" is a file with no values: root makes it before it fills it, or the first launcher is gone again. */
const LEFT: Readonly<
  Record<string, Readonly<Record<"launcher" | "plain", Partial<Record<Step, string>>>>>
> = {
  "none to boot": {
    launcher: {
      plist: "broken file",
      load: "broken file",
      "load hangs": "new file, loaded, runs new",
      start: "new file, loaded, runs new",
      "start hangs": "new file, loaded, runs new",
    },
    plain: {
      plist: "broken file",
      load: "new file",
      "load hangs": "new file, loaded, runs new",
      start: "new file, loaded, runs new",
      "start hangs": "new file, loaded, runs new",
    },
  },
  "login to boot": {
    launcher: {
      plist: "broken file",
      load: "old file",
      "load hangs": "old file, loaded",
      start: "old file, loaded",
      "start hangs": "old file, loaded",
    },
    plain: {
      plist: "broken file",
      load: "new file",
      "load hangs": "new file, loaded",
      start: "new file, loaded",
      // why: only root could end it: with no launcher nothing kills a Node that ignores the signal.
      "start hangs": "new file, loaded, runs new",
    },
  },
  "boot to login": {
    launcher: {
      plist: "none",
      load: "none",
      "load hangs": "none",
      start: "none",
      "start hangs": "none",
    },
    plain: {
      plist: "none",
      load: "none",
      "load hangs": "none",
      start: "none",
      "start hangs": "none",
    },
  },
  "boot to boot": {
    launcher: {},
    plain: {
      plist: "broken file",
      load: "new file",
      "load hangs": "new file, loaded, runs new",
      start: "new file, loaded, runs new",
      "start hangs": "new file, loaded, runs new",
    },
  },
  "boot to never": { launcher: { remove: "old file" }, plain: { remove: "old file" } },
};

const AGAIN = "To install it again: simlock daemon install --at-boot";
const LEFTOVER = `The new service is still there too, in ${BOOT_PLIST}`;
const TAKE_AWAY = ". It would start a second worker after the next restart. To take it away: ";
const SAYS: Readonly<Record<string, readonly string[]>> = {
  "none to boot": [
    "The new service is still here: taking it away failed too",
    "To take it away: simlock daemon uninstall",
  ],
  "login to boot": [
    "The service that was here is back, but taking the new one away failed too",
    LEFTOVER,
    `sudo rm ${BOOT_PLIST}. Or, to keep only the old start: simlock daemon install --at-login`,
  ],
  "boot to login": ["The service that was here is gone: putting it back failed too", AGAIN],
  "boot to boot": [
    "The service that was here is overwritten: putting the old one back failed too",
    AGAIN,
  ],
  "boot to never": ["The service that was here is in place, but starting it failed too", AGAIN],
};

interface End {
  readonly login: string;
  readonly boot: string;
  /** why: a worker that no service started. */
  readonly spawned: boolean;
  /** why: words of the message; none means that nothing of the service is said to be lost. */
  readonly says: readonly string[];
}

function leftoverWords(boot: string): string {
  const runs = boot.includes("runs") ? ", and its worker still runs" : "";
  const unload = boot.includes("loaded") ? `sudo launchctl bootout ${JOBS.boot}; ` : "";
  return `${LEFTOVER}${runs}${TAKE_AWAY}${unload}sudo rm`;
}

function expected({ from, gone, launcher, step, to }: Case): End {
  const way = `${from} to ${to}`;
  const boot = gone ? LEFT[way]?.[launcher ? "launcher" : "plain"][step] : undefined;
  if (boot === undefined) {
    return {
      login: from === "login" ? BACK : "none",
      boot: from === "boot" ? BACK : "none",
      spawned: from === "none",
      says: [],
    };
  }
  const says = SAYS[way] ?? [];
  return from === "login"
    ? { login: BACK, boot, spawned: false, says: [...says, leftoverWords(boot)] }
    : { login: "none", boot, spawned: !boot.includes("loaded"), says };
}

/** why: the call of a system command that does the step. */
const CALLS: Partial<Record<Step, RegExp>> = {
  plist: /\/usr\/bin\/tee /,
  load: /launchctl bootstrap /,
  "load hangs": /launchctl bootstrap /,
  remove: /\/bin\/rm /,
};

/** why: each fault happens once, at the first call that does the step, so the undoing meets a machine that works again. */
function breakAt(
  mac: TestMac,
  { gone, step, to }: Pick<Case, "gone" | "step" | "to">,
  onFault: () => void = () => undefined,
): void {
  const { filesystem, launchd } = mac;
  let broken = false;
  const fault = (): boolean => {
    if (broken) return false;
    broken = true;
    onFault();
    if (gone) {
      launchd.approved = false;
      launchd.sudo = "refuses";
    }
    return true;
  };
  const write = filesystem.writeFileAtomic.bind(filesystem);
  const remove = filesystem.rm.bind(filesystem);
  const run = launchd.run.bind(launchd);
  const target = step === "values" ? SERVICE_FILE : step === "plist" ? LOGIN_PLIST : undefined;
  if (step === "approval") mac.onStop = () => void fault();
  if (step === "start hangs")
    launchd.ignoresTerm = ({ ANDROID_HOME }) => ANDROID_HOME === "/sdk/new";
  if (step === "start" || step === "start hangs") {
    launchd.answers = async ({ ANDROID_HOME }) => ANDROID_HOME !== "/sdk/new" || !(fault() || true);
  }
  filesystem.writeFileAtomic = async (path, ...rest) => {
    if (path === target && !(step === "plist" && to === "boot") && fault()) {
      throw new Error("ENOSPC: no space left on device");
    }
    await write(path, ...rest);
  };
  filesystem.rm = async (path, ...rest) => {
    if (step === "remove" && path === LOGIN_PLIST && fault()) throw new Error("EPERM: denied");
    await remove(path, ...rest);
  };
  launchd.run = async (command, args, options) => {
    const does = CALLS[step]?.test([command, ...args].join(" ")) === true && !broken;
    if (!does) return run(command, args, options);
    if (step === "load hangs") await run(command, args, options);
    fault();
    return step === "load hangs"
      ? { code: null, stdout: "", stderr: "" }
      : { code: 5, stdout: "", stderr: "Input/output error" };
  };
}

const commandOf = (to: Way["to"]): readonly string[] =>
  to === "never" ? ["daemon", "uninstall"] : ["daemon", "install", `--at-${to}`];

// why: these are launchd's paths, which a Windows host joins with `\`.
describe.skipIf(process.platform === "win32")("a change of a macOS service that fails", () => {
  it.each(CASES.map((change) => [labelOf(change), change] as const))(
    "%s: the old service is back and runs, or the message says what is left and how to undo it",
    async (_label, change) => {
      const { from, launcher, to } = change;
      const mac = await TestMac.create({ launcher, shell: OLD });
      if (from !== "none") {
        const first = await mac.run([...commandOf(from)]);
        expect(first.code, first.stderr).toBe(0);
      } else await mac.run(["daemon", "start"]);
      const before = await mac.files();
      mac.shell = NEW;
      breakAt(mac, change);

      const { code, stderr } = await mac.run([...commandOf(to)]);

      const { message } = (
        JSON.parse(stderr.trim().split("\n").at(-1) ?? "") as { error: { message: string } }
      ).error;
      const end = expected(change);
      expect(code, message).toBe(1);
      expect(
        {
          login: await serviceOf(mac, "login"),
          boot: await serviceOf(mac, "boot"),
          spawned: mac.spawned,
        },
        message,
      ).toEqual({ login: end.login, boot: end.boot, spawned: end.spawned });
      for (const words of end.says) expect(message).toContain(words);
      if (end.says.length === 0) {
        expect(message).not.toMatch(/failed too|did not start again/);
        const { [`${HOME}/.simlock/daemon.log`]: _log, ...files } = await mac.files();
        const { [`${HOME}/.simlock/daemon.log`]: _old, ...old } = before;
        expect(files).toEqual(old);
      }
    },
  );
});

const AS_WORKER = ["setup", "--as", "worker", "--json"];
const START = "When should Simlock start?";
const AGENTS: readonly ScriptedAnswer[] = [
  ["Where should your agents find Simlock?", "enter"],
  ["Also connect Simlock's MCP server to Claude Code?", "enter"],
];

async function macFrom(from: "login" | "boot", launcher = true): Promise<TestMac> {
  const mac = await TestMac.create({ launcher, shell: OLD });
  expect((await mac.run([...commandOf(from)])).code).toBe(0);
  mac.shell = NEW;
  return mac;
}

/** why: the next load fails, and `sudo` has no approval and takes no password from then on, as when it ran out. */
function loseSudoAtLoad(mac: TestMac): void {
  let loads = 0;
  mac.launchd.onLoad = () => {
    loads += 1;
    mac.launchd.refusesLoads = loads === 1;
    mac.launchd.approved = false;
    mac.launchd.sudo = "refuses";
  };
}
function sudoWorksAgain({ launchd }: TestMac): void {
  launchd.onLoad = () => (launchd.refusesLoads = false);
  launchd.sudo = "accepts";
  launchd.approved = true;
}

/** why: the calls that change something, which are the ones a fault or a signal can leave half done. */
const CHANGES = /bootstrap|bootout|kickstart|^kill|\/usr\/bin\/(?:tee|install)|\/bin\/rm/;

async function brokenBy(change: Case): Promise<TestMac> {
  const mac = await TestMac.create({ launcher: change.launcher, shell: OLD });
  await mac.run(change.from === "none" ? ["daemon", "start"] : commandOf(change.from));
  mac.shell = NEW;
  return mac;
}

const messageOf = (stderr: string): string =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "") as { error: { message: string } }).error
    .message;

/** why: what each sentence of the message claims, held against what is there. */
async function untrue(mac: TestMac, used: Way["from"], message: string): Promise<string[]> {
  const is = { login: await serviceOf(mac, "login"), boot: await serviceOf(mac, "boot") };
  const now = used === "none" ? "" : is[used];
  const other = used === "none" ? `${is.login}${is.boot}` : is[used === "login" ? "boot" : "login"];
  const claims: readonly (readonly [boolean, boolean])[] = [
    [!message.includes("failed too"), used === "none" ? other === "nonenone" : now === BACK],
    [message.includes("is gone"), !/file/.test(now) || now.startsWith("no file")],
    [message.includes("is overwritten"), /^(?:new|broken) file/.test(now)],
    [message.includes("is in place, but starting"), now.startsWith("old file")],
    [message.includes("was here is back"), now === BACK && other !== "none"],
    [message.includes("The new service is still here"), other !== "nonenone"],
    [message.includes("The new service is still there too"), other !== "none"],
    [used !== "none" && message.includes(`rm ${PLISTS[used]}`), false],
  ];
  return claims.flatMap(([said, holds], index) =>
    said && !holds
      ? [`claim ${String(index)}: login ${is.login}; boot ${is.boot}; ${message}`]
      : [],
  );
}

describe.skipIf(process.platform === "win32")(
  "a change of a macOS service that fails twice",
  () => {
    const approved = CASES.filter(({ gone }) => !gone);

    it("puts the old service back when Ctrl-C is pressed again at each step, because it reaches no sudo", async () => {
      const cases = approved.flatMap((change) =>
        ["the stop", "the fault"].map((from) => ({ change, from })),
      );
      for (const { change, from } of cases) {
        const mac = await brokenBy(change);
        let presses = 0;
        let began = false;
        const stop = mac.onStop;
        mac.onStop = () => {
          began ||= from === "the stop";
          stop();
        };
        mac.launchd.ctrlC = () => {
          if (began) presses += Number(mac.signals.emit("SIGINT"));
          return began;
        };
        breakAt(mac, change, () => (began = true));
        const { code, stderr } = await mac.run([...commandOf(change.to)]);
        const { boot, login } = expected(change);
        const label = `${labelOf(change)}, pressed from ${from} on: ${stderr}`;
        expect(presses, label).toBeGreaterThan(1);
        expect(code, label).toBe(130);
        expect(
          { boot: await serviceOf(mac, "boot"), login: await serviceOf(mac, "login") },
          label,
        ).toEqual({ boot, login });
        expect(stderr, label).toContain("Still finishing the change under way");
        expect(stderr, label).not.toMatch(/failed too|interrupted/);
      }
    });

    it("does a step of the undoing again that a signal ended, before or after its work, and tells the truth when a step is refused", async () => {
      const faults = ["ended before", "ended after", "refused"] as const;
      let lost = 0;
      for (const change of approved) {
        for (const fault of faults) {
          for (let at = 1; ; at += 1) {
            const mac = await brokenBy(change);
            let undoing = false;
            breakAt(mac, change, () => (undoing = true));
            const run = mac.launchd.run.bind(mac.launchd);
            let steps = 0;
            mac.launchd.run = async (command, args, options) => {
              if (undoing && CHANGES.test([command, ...args].join(" "))) steps += 1;
              const hit = undoing && steps === at;
              if (!hit) return run(command, args, options);
              steps += 1;
              if (fault === "refused") return { code: 1, stdout: "", stderr: "Not now" };
              if (fault === "ended after") await run(command, args, options);
              return { code: null, signal: "SIGKILL", stdout: "", stderr: "" };
            };
            const { stderr } = await mac.run([...commandOf(change.to)]);
            if (steps < at) break;
            const label = `${labelOf(change)}, step ${String(at)} ${fault}`;
            const message = messageOf(stderr);
            expect(await untrue(mac, change.from, message), label).toEqual([]);
            if (fault === "refused") lost += Number(message.includes("failed too"));
            else expect(message, label).not.toContain("failed too");
          }
        }
      }
      expect(lost).toBeGreaterThan(20);
    });

    /** why: a worker of one service and a second service beside it, which an earlier change could not take away. */
    const both = (["login", "boot"] as const).flatMap((used) =>
      (["login", "boot"] as const).flatMap((to) =>
        [true, false].flatMap((launcher) =>
          NEW_JOB
            // why: with the launcher this change writes and loads no plist.
            .filter(
              (step) => !(launcher && used === "boot" && to === used) || step.startsWith("start"),
            )
            .flatMap((step) =>
              [true, false].map((gone) => ({ from: used, gone, launcher, step, to })),
            ),
        ),
      ),
    );

    it.each(both.map((change) => [labelOf(change), change] as const))(
      "from both, %s: the one in use is back or named as it is, never as the new one",
      async (_label, change) => {
        const { from, launcher, to } = change;
        const other = from === "login" ? "boot" : "login";
        const second = (await (await macFrom(other, launcher)).files())[PLISTS[other]] ?? "";
        const mac = await macFrom(from, launcher);
        await mac.put(PLISTS[other], second);
        breakAt(mac, change);
        const { code, stderr } = await mac.run([...commandOf(to)]);
        const message = messageOf(stderr);
        const lost = message.includes("failed too");
        const asBefore =
          (await mac.files())[PLISTS[other]] === second && !mac.launchd.isLoaded(JOBS[other]);
        expect(code).toBe(1);
        expect(await untrue(mac, from, message)).toEqual([]);
        // why: with no `sudo` only the service before login can be lost, and nobody asked for a second one back.
        expect(lost && (!change.gone || (from === "login" && to === "login")), message).toBe(false);
        expect(asBefore && message.includes("The new service is still there too")).toBe(false);
        expect(message.includes(`daemon install --at-${from}`)).toBe(lost);
      },
    );
  },
);

describe.skipIf(process.platform === "win32")("a change of a service that setup makes", () => {
  it("writes nothing for a lease that begins at any moment before the worker is stopped", async () => {
    for (const kind of ["login", "boot"] as const) {
      let refused = 0;
      for (let at = 1; ; at += 1) {
        const mac = await macFrom(kind);
        const before = await mac.files();
        let looks = 0;
        let stopped = false;
        const from = mac.launchd.commands.length;
        mac.onStop = () => (stopped = true);
        Object.defineProperty(mac, "leases", {
          get: () => {
            looks += 1;
            return looks < at ? [] : [{ id: "lse_late" }];
          },
        });
        await mac.run([...AS_WORKER, `--start-at-${kind}`]);
        if (stopped) break;
        refused += 1;
        expect(await mac.files(), `${kind}, look ${String(at)}`).toEqual(before);
        // why: a launcher that was written and put back again leaves the same files.
        const written = mac.launchd.commands.slice(from).filter((line) => line.includes(" -f "));
        expect(written, `${kind}, look ${String(at)}`).toEqual([]);
      }
      expect(refused, `${kind}: the lease is looked for right before the stop`).toBeGreaterThan(2);
    }
  });

  it("reports a before-login service whose new folder stops the worker as failed, with the old folder back and in use, asked or by flags", async () => {
    const byFlags = await macFrom("boot");
    byFlags.diesWith = "/sdk/new";
    const flags = await byFlags.run([...AS_WORKER, "--start-at-boot"]);
    expect(flags.code).toBe(1);
    const { steps } = JSON.parse(flags.stdout) as {
      steps: { step: string; outcome: string; reason?: string }[];
    };
    expect(steps[0]).toMatchObject({ step: "service", outcome: "failed" });
    expect(steps[1]).toMatchObject({ step: "machine", outcome: "skipped" });
    expect(steps[1]?.reason).toContain("ANDROID_HOME is /sdk/old, not /sdk/new");
    expect(await serviceOf(byFlags, "boot")).toBe(BACK);

    const asked = await macFrom("boot");
    asked.diesWith = "/sdk/new";
    const { code, terminal } = await asked.visit(
      ["Write the new ANDROID_HOME into the service?", "y"],
      [START, "enter"],
      ...AGENTS,
    );
    expect(code).toBe(1);
    expect(terminal.screen).toContain(" ERR  The service was not changed");
    expect(await serviceOf(asked, "boot")).toBe(BACK);
  });

  it("exits 1 after a first service that failed and could not be taken away, until a later answer takes it away or makes it work", async () => {
    const firstBoot = async (...last: readonly ScriptedAnswer[]) => {
      const mac = await TestMac.create({ shell: OLD });
      mac.diesWith = "/sdk/old";
      mac.launchd.onLoad = () => {
        mac.launchd.approved = false;
        mac.launchd.sudo = "refuses";
      };
      let prompts = 0;
      mac.launchd.onPasswordPrompt = () => {
        prompts += 1;
        mac.diesWith = undefined;
        // why: the first is for taking the service away again, and the second for the next answer.
        if (prompts > 1) sudoWorksAgain(mac);
      };
      return { mac, visit: await mac.visit([START, "2", "enter"], ...last) };
    };

    const stopped = await firstBoot([START, "ctrl-c"]);
    expect(stopped.visit.code).toBe(1);
    expect(stopped.visit.terminal.screen).toContain(" ERR  The service is not as it was");
    expect(stopped.visit.terminal.screen).toContain("Stopped. The service is not as it was.");

    const away = await firstBoot([START, "enter"], ...AGENTS);
    expect(away.visit.code, away.visit.terminal.screen).toBe(0);
    expect(await serviceOf(away.mac, "boot")).toBe("none");

    const works = await firstBoot([START, "2", "enter"], ...AGENTS);
    expect(works.visit.code, works.visit.terminal.screen).toBe(0);
    expect(await serviceOf(works.mac, "boot")).toBe(BACK);
  });

  it("says that nothing more was changed when a signal ends the visit during the answer that repairs a lost service", async () => {
    const mac = await macFrom("boot", false);
    mac.diesWith = "/sdk/new";
    mac.launchd.onLoad = () => {
      mac.launchd.approved = false;
      mac.launchd.sudo = "refuses";
    };
    let prompts = 0;
    let sent = 0;
    mac.launchd.onPasswordPrompt = () => {
      prompts += 1;
      if (prompts < 2) return;
      sudoWorksAgain(mac);
      mac.launchd.onLoad = () => {
        sent += 1;
        mac.signals.emit("SIGTERM");
      };
    };
    const { code, terminal } = await mac.visit(
      ["Write the new ANDROID_HOME into the service?", "y"],
      [START, "enter"],
    );
    expect(sent).toBe(1);
    expect(terminal.screen).toContain(" ERR  The service is not as it was");
    expect(terminal.screen).toContain("Stopped. Nothing more was changed.");
    expect(code).toBe(130);
    expect(await serviceOf(mac, "boot")).toBe(BACK);
  });

  it("tries again with the values the service had when a new folder was what lost it", async () => {
    const mac = await macFrom("boot", false);
    mac.diesWith = "/sdk/new";
    mac.launchd.onLoad = () => {
      mac.launchd.approved = false;
      mac.launchd.sudo = "refuses";
    };
    let prompts = 0;
    mac.launchd.onPasswordPrompt = () => {
      prompts += 1;
      if (prompts > 1) sudoWorksAgain(mac);
    };
    const { code, terminal } = await mac.visit(
      ["Write the new ANDROID_HOME into the service?", "y"],
      [START, "enter"],
      ...AGENTS,
    );
    expect(code, terminal.screen).toBe(1);
    expect(terminal.screen).toContain(" ERR  The service is not as it was");
    expect(await serviceOf(mac, "boot")).toBe(BACK);
  });

  it("takes the second service away when the start that stayed is chosen again in a later run, asked or by flags", async () => {
    for (const later of ["asked", "flags"]) {
      const mac = await macFrom("login");
      mac.shell = OLD;
      loseSudoAtLoad(mac);
      expect((await mac.run([...commandOf("boot")])).code, later).toBe(1);
      expect(await serviceOf(mac, "boot"), later).toBe("old file");
      sudoWorksAgain(mac);
      const { code, terminal } =
        later === "asked"
          ? await mac.visit([START, "enter"], ...AGENTS)
          : await mac.run([...AS_WORKER, "--start-at-login"]);
      expect(code, terminal.screen).toBe(0);
      expect(await serviceOf(mac, "boot"), later).toBe("none");
      expect(await serviceOf(mac, "login"), later).toBe(BACK);
    }
  });
});

describe.skipIf(process.platform === "win32")("a signal while a service is changed", () => {
  const listeners = ({ signals }: TestMac) => [
    signals.listenerCount("SIGINT"),
    signals.listenerCount("SIGTERM"),
    signals.listenerCount("SIGHUP"),
  ];

  it("waits for the change, or for its undoing, and then exits 130 and says what failed", async () => {
    const commands = [
      [...AS_WORKER, "--start-at-boot"],
      ["daemon", "install", "--at-boot"],
    ];
    const cases = ["SIGHUP", "SIGINT", "SIGTERM"].flatMap((signal) =>
      commands.flatMap((argv) => [true, false].map((fails) => ({ argv, fails, signal }))),
    );
    for (const { argv, fails, signal } of cases) {
      const mac = await macFrom("login");
      const before = await mac.files();
      if (fails) mac.diesWith = "/sdk/new";
      mac.launchd.onLoad = () => void mac.signals.emit(signal);
      const label = `${signal}, ${argv.join(" ")}, ${fails ? "fails" : "works"}`;
      const { code, stderr, stdout } = await mac.run(argv);
      expect({ code, stdout }, label).toEqual({ code: 130, stdout: "" });
      expect(stderr, label).toContain("Stopping when the change under way has ended.");
      expect(stderr, label).toMatch(fails ? /Stopped\. .*answered nothing/ : /"Stopped\."/);
      expect(listeners(mac), label).toEqual([0, 0, 0]);
      expect([await serviceOf(mac, "login"), await serviceOf(mac, "boot")], label).toEqual(
        fails ? [BACK, "none"] : ["none", "new file, loaded, runs new"],
      );
      if (fails) expect(await mac.files(), label).toEqual(before);
    }
  });

  it("puts the service back after a terminal that closed, whose streams fail at each line", async () => {
    const mac = await macFrom("login");
    mac.diesWith = "/sdk/new";
    // why: as Node's own streams, which end the process when an error has no listener.
    const output = new EventEmitter();
    let failed = 0;
    mac.output = {
      on: (event, listener) => output.on(event, listener),
      write: () => {
        failed += 1;
        output.emit("error", new Error("write EIO"));
      },
    };
    mac.launchd.onLoad = () => void mac.signals.emit("SIGHUP");
    expect((await mac.run([...commandOf("boot")])).code).toBe(130);
    expect(failed).toBeGreaterThan(1);
    expect([await serviceOf(mac, "login"), await serviceOf(mac, "boot")]).toEqual([BACK, "none"]);
  });

  it("lets a restart of the worker end, and answers a service that is lost with its error and exit 1", async () => {
    const restarted = await macFrom("login");
    restarted.shell = OLD;
    restarted.onStop = () => void restarted.signals.emit("SIGINT");
    expect((await restarted.run(AS_WORKER)).code).toBe(130);
    expect(await serviceOf(restarted, "login")).toBe(BACK);

    const lost = await macFrom("boot");
    loseSudoAtLoad(lost);
    const lose = lost.launchd.onLoad;
    lost.launchd.onLoad = () => {
      lose();
      lost.signals.emit("SIGINT");
    };
    const { code, stderr } = await lost.run([...commandOf("login")]);
    expect(code).toBe(1);
    expect(stderr).toContain("The service that was here is gone");
  });

  const NOT_KNOWN = "it is not known whether it does";
  const CHECK = "To check: simlock daemon status";
  /** why: the service has the old folder, and `plain` leaves it there, so the worker is only restarted. */
  const SILENCES = [
    { plain: true, from: 3, says: ["had not answered", "was not asked to stop", CHECK] },
    { plain: true, from: "stop", says: ["it is not known whether it stops", CHECK] },
    { plain: true, from: "end", says: ["was asked to stop, and had not ended", CHECK] },
    { plain: true, from: "start", says: ["was stopped to restart it", NOT_KNOWN, CHECK] },
    { plain: false, from: 3, says: ["had not answered", "was not restarted", CHECK] },
    { plain: false, from: "stop", says: ["The service is as it was", "whether it stops", CHECK] },
    { plain: false, from: "end", says: ["The service is as it was", "had not ended", CHECK] },
    { plain: false, from: "start", says: ["The service is as it was", NOT_KNOWN, CHECK] },
  ] as const;

  type Silence = (typeof SILENCES)[number];

  /** why: a stop while the worker is silent, by a signal to the command with flags or by the key in the wizard, which has looked at the worker once more by then. */
  async function stoppedInSilence({ from, plain }: Silence, how: string, argv = AS_WORKER) {
    const mac = await macFrom("login");
    if (plain) mac.shell = OLD;
    const before = await mac.files();
    const isKey = how === "Ctrl-C";
    mac.looks = 0;
    mac.silentFrom = from === 3 && isKey ? 4 : from;
    const ended = await stopAtSilence(mac, how, {
      argv: isKey ? ["setup"] : argv,
      ...(isKey ? { answers: [[USE, "enter"]] } : {}),
      withinMs: 30_000,
    });
    return { before, mac, ...ended };
  }

  it.each(
    SILENCES.flatMap((silence) =>
      ["SIGINT", "SIGTERM", "Ctrl-C"].map(
        (how) =>
          [how, silence.plain ? "restart" : "change", String(silence.from), silence] as const,
      ),
    ),
  )(
    "%s ends setup in time when the worker answers nothing in a %s from %s on, says what is known, and leaves the service as it was",
    async (how, _what, _from, silence) => {
      const { before, code, mac, said } = await stoppedInSilence(silence, how);
      expect(code, said).toBe(130);
      for (const words of silence.says) expect(said).toContain(words);
      expect(await mac.files()).toEqual(before);
      expect(mac.unanswered).toBe(0);
      expect(mac.clock.pendingTimerCount).toBe(0);
      expect(listeners(mac)).toEqual([0, 0, 0]);
    },
  );

  it("ends setup by flags from its first look at a silent worker on, says so while it waits, and changes nothing", async () => {
    for (const how of ["SIGHUP", "SIGINT", "SIGTERM"]) {
      const mac = await macFrom("login");
      const before = await mac.files();
      mac.looks = 0;
      mac.silentFrom = 1;
      const { code, said } = await stopAtSilence(mac, how, { argv: AS_WORKER, withinMs: 30_000 });
      expect(code, how).toBe(130);
      expect(said, how).toContain("The worker had not answered when the wait for it ended");
      expect(said, how).toContain(CHECK);
      expect(await mac.files(), how).toEqual(before);
      expect([mac.unanswered, mac.clock.pendingTimerCount, ...listeners(mac)], how).toEqual([
        0, 0, 0, 0, 0,
      ]);
    }

    const mac = await macFrom("login");
    mac.looks = 0;
    mac.silentFrom = 1;
    // why: nobody stops it before it has said that it waits.
    mac.onSilence = () => void mac.clock.setTimer(8_000, () => void mac.signals.emit("SIGINT"));
    const ended = mac.run(AS_WORKER);
    await advanceUntil(mac.clock, ended, { withinMs: 30_000, stepMs: 500 });
    expect((await ended).stderr).toContain("The worker has not answered yet. Still waiting");
  });

  it("changes nothing more after a stop at the machine check that follows a refresh that failed", async () => {
    const mac = await macFrom("login");
    // why: the service has this folder, so the worker is only restarted.
    mac.shell = OLD;
    mac.startFails = new Error("no room");
    mac.connections = 0;
    mac.silentAt = 2;
    const argv = [...AS_WORKER, "--mcp", "--tool", "claude-code"];
    const { code, said, silences } = await stopAtSilence(mac, "SIGINT", {
      argv,
      withinMs: 30_000,
    });
    expect({ code, silences }, said).toEqual({ code: 130, silences: 1 });
    expect(said).toContain("had not said what this machine has");
    expect(mac.toolRuns).toEqual([]);
  });

  it("ends by a signal while another restart of the worker runs, and says so", async () => {
    for (const flags of [[], ["--start-at-login"]]) {
      const mac = await macFrom("login");
      if (flags.length === 0) mac.shell = OLD;
      let asked = 0;
      mac.restarts = () => {
        asked += 1;
        if (asked === 3) mac.signals.emit("SIGTERM");
        return true;
      };
      const { code, stderr } = await mac.run([...AS_WORKER, ...flags]);
      expect(code, stderr).toBe(130);
      expect(stderr).toContain("Another restart of the worker still ran");
      expect(stderr).toContain(CHECK);
      expect(listeners(mac)).toEqual([0, 0, 0]);
    }
  });

  it("ends daemon install and daemon uninstall in time too, with the service as it was", async () => {
    for (const command of ["install", "uninstall"]) {
      for (const silence of SILENCES.filter(({ from, plain }) => !plain && from !== 3)) {
        // why: an uninstall starts no worker.
        if (command === "uninstall" && silence.from === "start") continue;
        for (const how of ["SIGINT", "SIGTERM"]) {
          const { before, code, mac, said } = await stoppedInSilence(silence, how, [
            "daemon",
            command,
          ]);
          const label = `${command}, ${how}, ${silence.from}: ${said}`;
          expect(code, label).toBe(130);
          for (const words of silence.says) expect(said, label).toContain(words);
          expect(said, label).toContain("If it does not run, start it: simlock daemon start");
          expect(await mac.files(), label).toEqual(before);
          expect([mac.unanswered, ...listeners(mac)], label).toEqual([0, 0, 0, 0]);
        }
      }
    }
  });

  it("says that the worker runs again when it was silent only on the new service", async () => {
    const mac = await macFrom("login");
    mac.silentAt = mac.connections + 1;
    const argv = ["daemon", "install"];
    const { code, said } = await stopAtSilence(mac, "SIGTERM", { argv, withinMs: 30_000 });
    expect(code, said).toBe(130);
    expect(said).toContain("The service is as it was, and the worker runs again.");
    expect(await serviceOf(mac, "login")).toBe(BACK);
  });

  it("ends in time when the worker is silent at the start that follows a service that failed", async () => {
    const mac = await TestMac.create({ shell: OLD });
    mac.launchd.refusesLoads = true;
    mac.silentFrom = "start";
    const argv = [...AS_WORKER, "--start-at-login"];
    const { code, said } = await stopAtSilence(mac, "SIGTERM", { argv, withinMs: 30_000 });
    expect(code, said).toBe(130);
    expect(said).toContain(NOT_KNOWN);
    expect(mac.unanswered).toBe(0);
  });

  it("lets a slow write of the service end after a stop, and gives the worker time to start with it", async () => {
    const mac = await macFrom("login");
    const run = mac.launchd.run.bind(mac.launchd);
    let slow = 0;
    mac.launchd.run = async (command, args, options) => {
      if (slow === 0 && CALLS.load?.test([command, ...args].join(" ")) === true) {
        slow += 1;
        mac.signals.emit("SIGINT");
        // why: longer than a stopped setup waits for a worker.
        mac.clock.advance(60_000);
      }
      return run(command, args, options);
    };
    const { code, stderr } = await mac.run([...AS_WORKER, "--start-at-boot"]);
    expect(slow).toBe(1);
    expect(code, stderr).toBe(130);
    expect(stderr).toContain('"Stopped."');
    expect([await serviceOf(mac, "login"), await serviceOf(mac, "boot")]).toEqual([
      "none",
      "new file, loaded, runs new",
    ]);
  });

  it("lets the undoing ask for the password after a Ctrl-C at the wizard's own keys", async () => {
    const mac = await macFrom("boot");
    mac.shell = OLD;
    const terminal = new FakeTerminal([
      [USE, "enter"],
      [START, "1", "enter"],
    ]);
    let loads = 0;
    mac.launchd.onLoad = () => {
      loads += 1;
      mac.launchd.refusesLoads = loads === 1;
      if (loads > 1) return;
      mac.launchd.approved = false;
      terminal.interrupt();
    };
    const { code } = await mac.run(["setup"], terminal);
    expect(code, terminal.screen).toBe(130);
    expect(await serviceOf(mac, "boot")).toBe(BACK);
  });

  it("ends the wizard after the undoing with exit 130 and the reason on the screen", async () => {
    const mac = await macFrom("login");
    mac.shell = OLD;
    let loads = 0;
    mac.launchd.onLoad = () => {
      loads += 1;
      mac.launchd.refusesLoads = loads === 1;
      mac.signals.emit("SIGTERM");
    };
    const { code, terminal } = await mac.visit([START, "2", "enter"]);
    expect(code).toBe(130);
    expect(terminal.screen).toContain(" ERR  Setup was stopped");
    expect(terminal.screen.replaceAll(/\n│?/g, "")).toContain("The service is as it was.");
    expect(terminal.screen).toContain("Stopped. Nothing more was changed.");
    expect(await serviceOf(mac, "login")).toBe(BACK);
  });
});

describe("a change of the Windows task whose new daemon is not ready in time", () => {
  it("ends that daemon before the old task comes back, because it outlives its task, and says when none starts again", async () => {
    for (const recovers of [true, false]) {
      const stops: string[] = [];
      const late = new Error("The daemon is still starting");
      const manager: FakeServiceManager = new FakeServiceManager({
        manager: "task-scheduler",
        state: { state: "installed", path: "\\task" },
        onInstall: () => void (mac.startFails = late),
        onRestore: () => {
          stops.push("restored");
          if (recovers) mac.startFails = undefined;
        },
      });
      const mac = await TestMac.create({ manager, shell: OLD });
      expect((await mac.run(["daemon", "start"])).code).toBe(0);
      mac.onStop = () => void stops.push("stopped");
      const { code, stderr } = await mac.run(["daemon", "install"]);
      expect(code).toBe(1);
      expect(stops).toEqual(["stopped", "stopped", "restored"]);
      expect(stderr).toContain("The daemon is still starting");
      expect(stderr.includes("The service is as it was, but its daemon did not start again")).toBe(
        !recovers,
      );
    }
  });
});
