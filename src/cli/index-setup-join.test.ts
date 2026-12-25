import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { FakeStdinLine, FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { FakeServiceManager } from "../ports/service/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import {
  CONFIG,
  type MacOptions,
  stopAtSilence,
  type TestGateway,
  TestMac,
  USE,
  type Visit,
} from "./test-setup.js";

const A = "ws://127.0.0.1:4801";
const B = "ws://127.0.0.1:4802";
const TOKEN_A = "slk_token-of-gateway-A";
const TOKEN_B = "slk_token-of-gateway-B";
const BAD = "slk_bad-token-for-B";
const FILE = "/work/project/token";
const JOIN_B = ["setup", "--as", "worker", "--join", B, "--join-token-file", FILE];
const OLD = {
  gateway: {
    url: A,
    token: TOKEN_A,
    label: "mac-mini-2",
    headers: { "x-proxy-secret": "hush-of-the-proxy" },
    localLeases: "deny",
  },
  idle: { shutdownAfterMs: 1234 },
};
const START = "When should Simlock start?";
const AGENTS = "Will agents on this machine lease devices too?";
const NEXT = "What should setup do now?";
const ADDRESS = "Gateway address";
const TOKEN = "Join token";
const typed = (question: string, text: string): ScriptedAnswer => [question, ...text, "enter"];

interface Step {
  readonly step: string;
  readonly outcome: string;
  readonly reason?: string;
}
const joinOf = ({ stdout }: Pick<Visit, "stdout">): Step | undefined =>
  (JSON.parse(stdout) as { steps: Step[] }).steps.find(({ step }) => step === "join");
const messageOf = (stderr: string): string =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}") as { error: { message: string } }).error
    .message;
const wordsOf = (screen: string): string => screen.replaceAll(/\n│?/g, " ").replaceAll(/\s+/g, " ");

/** why: a gateway that knows one token. */
const knows =
  (good: string): TestGateway =>
  (token) =>
    token === good
      ? { state: "connected" }
      : { state: "refused", reason: "the gateway does not know this token (HTTP 401)" };

async function macWith(
  config: object | undefined,
  token = BAD,
  options?: MacOptions,
): Promise<TestMac> {
  const mac = await TestMac.create(options);
  mac.gateways.set(A, knows(TOKEN_A)).set(B, knows(TOKEN_B));
  if (config !== undefined) await mac.put(CONFIG, JSON.stringify(config));
  await mac.put(FILE, `${token}\n`);
  return mac;
}

/** why: a worker that already runs on what the file says. */
async function running(
  config: object | undefined,
  token = BAD,
  options?: MacOptions,
): Promise<TestMac> {
  const mac = await macWith(config, token, options);
  const first = await mac.run(["setup", "--as", "worker"]);
  expect(first.code, first.stderr).toBe(0);
  mac.told.length = 0;
  return mac;
}

const inTime = async (mac: TestMac, visit: Promise<Visit>, withinMs: number): Promise<Visit> => {
  await advanceUntil(mac.clock, visit, { withinMs, stepMs: 100 });
  return visit;
};

describe.skipIf(process.platform === "win32")("simlock setup --join", () => {
  it("puts back the real token, headers and every other value after a refused join, though the worker masks them, and the worker is connected to its old gateway, without ever reporting connected for the new one", async () => {
    const mac = await running(OLD);
    const { code, stdout, stderr } = await mac.run([...JOIN_B, "--json"]);

    expect(code).toBe(1);
    expect(joinOf({ stdout })).toEqual({
      step: "join",
      outcome: "failed",
      reason:
        "refused: the gateway does not know this token (HTTP 401). The old settings are back.",
    });
    expect(mac.told).toContain(`${B} ${BAD} refused`);
    expect(await mac.config()).toEqual(OLD);
    expect(mac.gatewayNow()).toBe("connected");
    expect(mac.told.at(-1)).toBe(`${A} ${TOKEN_A} connected`);
    expect(`${stdout}${stderr}`).not.toMatch(/Connected to|"connected"/);
  });

  it("takes the gateway key away again, and turns HTTP back on, on a worker that had no gateway", async () => {
    for (const before of [undefined, {}, { http: { enabled: true, port: 4999 } }]) {
      const mac = await running(before);
      expect((await mac.run(JOIN_B)).code).toBe(1);
      expect((await mac.config()) ?? {}).toEqual(before ?? {});
      expect(mac.gatewayNow()).toBeUndefined();

      await mac.put(FILE, TOKEN_B);
      const good = await mac.run([...JOIN_B, "--json"]);
      expect(good.code, good.stdout).toBe(0);
      expect(await mac.config()).toEqual({
        gateway: { url: B, token: TOKEN_B },
        ...(before?.http === undefined ? {} : { http: { enabled: false, port: 4999 } }),
      });
      expect(good.stderr).toContain("A joined worker serves no HTTP and no console of its own");
    }
  });

  it("joins a new address without the old headers and localLeases and says so, and keeps them for the same address", async () => {
    const mac = await running(OLD, TOKEN_B);
    const other = await mac.run([...JOIN_B, "--json"]);
    expect(other.code, other.stdout).toBe(0);
    const told = "gateway.headers and gateway.localLeases of the old one are dropped";
    expect(other.stderr).toContain(told);
    expect(joinOf(other)?.reason).toContain(told);
    expect(await mac.config()).toEqual({
      ...OLD,
      gateway: { url: B, token: TOKEN_B, label: "mac-mini-2" },
    });

    const same = await running(OLD, "slk_second");
    same.gateways.set(`${A}/`, knows("slk_second"));
    const renewed = [...JOIN_B.map((word) => (word === B ? `${A}/` : word)), "--label", "mini"];
    const again = await same.run([...renewed, "--json"]);
    expect(again.code, again.stdout).toBe(0);
    expect(again.stderr).not.toContain("dropped");
    expect(await same.config()).toEqual({
      ...OLD,
      gateway: { ...OLD.gateway, url: `${A}/`, token: "slk_second", label: "mini" },
    });
  });

  it("does not believe a worker that another command launched on the old settings, while joining and while putting them back", async () => {
    // why: the old token still works at the same address, so only the settings tell the two workers apart.
    const mac = await running(OLD);
    const same = JOIN_B.map((word) => (word === B ? A : word));
    let left = 1;
    mac.onStop = () => {
      // why: the machine step restarts the worker first; the join's own restart is the one that races.
      if (mac.told.length > 0 && left-- > 0) mac.racers = 1;
    };
    mac.onSettings = () => void mac.told.push("written");
    const { code, stdout } = await mac.run([...same, "--json"]);
    expect(code).toBe(1);
    expect(joinOf({ stdout })?.reason).toContain("refused: the gateway does not know this token");
    expect(await mac.config()).toEqual(OLD);

    const back = await running(OLD);
    let written = 0;
    back.onSettings = () => {
      written += 1;
      if (written === 2) back.racers = 1;
    };
    expect((await back.run(JOIN_B)).code).toBe(1);
    expect(back.racers).toBe(0);
    expect(back.gatewayNow()).toBe("connected");
  });

  it("ends the wait at once for refused and incompatible, joins a gateway that starts 10 seconds late, and gives up on a silent or absent one after 60 seconds", async () => {
    const wait = async (gateway: TestGateway) => {
      const mac = await running(undefined, TOKEN_B);
      mac.gateways.set(B, gateway);
      const from = mac.clock.now();
      const visit = await inTime(mac, mac.run([...JOIN_B, "--json"]), 61_000);
      return { code: visit.code, after: mac.clock.now() - from, reason: joinOf(visit)?.reason };
    };
    expect(await wait(() => ({ state: "refused", reason: "no" }))).toEqual({
      code: 1,
      after: 0,
      reason: "refused: no. The old settings are back.",
    });
    expect(await wait(() => ({ state: "incompatible", reason: "too old" }))).toEqual({
      code: 1,
      after: 0,
      reason: "incompatible: too old. The old settings are back.",
    });
    const late = await wait((_token, upMs) =>
      upMs < 10_000 ? { state: "unreachable", reason: "ECONNREFUSED" } : { state: "connected" },
    );
    expect(late).toMatchObject({ code: 0, reason: expect.stringContaining(`Connected to ${B}`) });
    expect(late.after).toBeGreaterThanOrEqual(10_000);

    const silent = await wait(() => ({ state: "connecting" }));
    expect(silent.code).toBe(1);
    expect(silent.after).toBeGreaterThanOrEqual(60_000);
    expect(silent.reason).toContain(
      "accepted the connection and did not finish the handshake within 60 s. See simlock daemon logs",
    );
    const absent = await wait(() => ({ state: "unreachable", reason: "ECONNREFUSED" }));
    expect(absent.reason).toContain("unreachable: ECONNREFUSED. The worker tried for 60 s");
  });

  it("puts the old settings back for a signal at every point between the first write and the end of the wait, and exits 130", async () => {
    const points: Record<string, (mac: TestMac, stop: () => void) => void> = {
      "after the write": (mac, stop) => void (mac.onSettings = stop),
      "while the worker stops": (mac, stop) =>
        void (mac.onSettings = () => void (mac.onStop = stop)),
      "while the worker starts": (mac, stop) =>
        void (mac.onSettings = () => void (mac.onStart = stop)),
      "in the wait": (mac, stop) =>
        void mac.gateways.set(B, () => {
          stop();
          return { state: "connecting" };
        }),
    };
    for (const [point, arrange] of Object.entries(points)) {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        const mac = await running(OLD, TOKEN_B);
        let stops = 0;
        arrange(mac, () => {
          if (stops === 0) mac.signals.emit(signal);
          stops += 1;
        });
        const { code, stdout } = await mac.run([...JOIN_B, "--json"]);
        expect(stops, point).toBeGreaterThan(0);
        expect({ code, stdout }, point).toEqual({ code: 130, stdout: "" });
        expect(await mac.config(), point).toEqual(OLD);
        expect(await mac.running(), point).toBe(true);
        expect(mac.gatewayNow(), point).toBe("connected");
      }
    }
  });

  it("ends in time when the worker answers nothing from the restart for the join on, with the old settings back in the file and the state of the worker as not known", async () => {
    for (const silentFrom of ["stop", "end", "start"] as const) {
      for (const how of ["SIGTERM", "Ctrl-C"]) {
        const label = `${how}, silent from ${silentFrom}`;
        const mac = await running(OLD, TOKEN_B);
        // why: the restart before the join is not the one meant here.
        mac.onSettings = () => void (mac.silentFrom = silentFrom);
        const { code, said, silences } = await stopAtSilence(mac, how, {
          ...(how === "Ctrl-C"
            ? {
                argv: ["setup"],
                answers: [[USE, "enter"], typed(ADDRESS, B), typed(TOKEN, TOKEN_B)] as const,
              }
            : { argv: JOIN_B }),
          withinMs: 120_000,
        });
        expect(silences, `${label}: ${said}`).toBeGreaterThan(0);
        expect(code, `${label}: ${said}`).toBe(1);
        expect(said, label).toContain("Its old settings are back. The worker ");
        expect(said, label).toContain("To check: simlock daemon status");
        expect(said, label).not.toContain("does not run with them");
        expect(await mac.config(), label).toEqual(OLD);
        expect(mac.unanswered, label).toBe(0);
      }
    }
  });

  it("does not tell what a stop found of the worker once the old settings are back and it runs again", async () => {
    // why: the look before the restart, and the request to stop.
    for (const look of [1, 2]) {
      const mac = await running(OLD, TOKEN_B);
      mac.onSettings = () => void (mac.silentFrom ??= mac.looks + look);
      const { code, said, silences } = await stopAtSilence(mac, "SIGTERM", {
        argv: JOIN_B,
        withinMs: 30_000,
      });
      expect({ code, silences }, said).toEqual({ code: 130, silences: 1 });
      expect(said).toContain('"Stopped."');
      expect(await mac.config()).toEqual(OLD);
      expect(mac.gatewayNow()).toBe("connected");
    }
  });

  it("leaves no worker down without a word when it is stopped during the restart for a join that writes nothing", async () => {
    const C = "slk_already-in-the-file";
    const JOIN_A = JOIN_B.map((word) => (word === B ? A : word));
    /** why: the file has the join that is asked for, and another command started the worker on the one before it. */
    const behind = async (atJoin: (mac: TestMac) => void) => {
      const mac = await running(OLD, C);
      mac.gateways.set(A, () => ({ state: "connected" }));
      const file = { ...OLD, gateway: { ...OLD.gateway, token: C } };
      await mac.put(CONFIG, JSON.stringify(file));
      mac.racers = 1;
      mac.onDoctor = async () => atJoin(mac);
      const visit = await inTime(mac, mac.run(JOIN_A), 30_000);
      expect(visit.code, visit.stderr).toBe(130);
      expect(await mac.config()).toEqual(file);
      return { mac, stderr: visit.stderr };
    };
    const silent = await behind((mac) => {
      mac.silentFrom = "start";
      mac.onSilence = () => setImmediate(() => mac.signals.emit("SIGTERM"));
    });
    expect(silent.stderr).toContain(
      "The worker was stopped to restart it. The worker had not said",
    );
    expect(silent.stderr).toContain("start it: simlock daemon start");
    expect(silent.stderr).not.toContain("did not start again");

    const healthy = await behind((mac) => {
      mac.onStop = () => void mac.signals.emit("SIGTERM");
    });
    expect(healthy.stderr).toContain('"Stopped."');
    expect(await healthy.mac.running()).toBe(true);

    const failing = await behind((mac) => {
      mac.onStop = () => {
        mac.startFails = new Error("no room");
        mac.signals.emit("SIGTERM");
      };
    });
    expect(failing.stderr).toContain(
      "The worker was stopped to restart it, and did not start again: no room",
    );
  });

  it("puts the old settings back when the worker does not start with the new ones, and when it closes the connection after it wrote them", async () => {
    const failures: Record<string, (mac: TestMac) => void> = {
      "a start that fails": (mac) => {
        mac.onStart = () => {
          mac.startFails = mac.told.includes("written") ? new Error("port in use") : undefined;
          mac.told.length = 0;
        };
        mac.onSettings = () => {
          mac.onSettings = () => undefined;
          mac.told.push("written");
        };
      },
      "a connection that closes": (mac) => {
        mac.onSettings = () => {
          mac.onSettings = () => undefined;
          throw new SimlockError("DAEMON_CONNECTION_LOST", "transport", "closed", {});
        };
      },
    };
    for (const [failure, arrange] of Object.entries(failures)) {
      const mac = await running(OLD, TOKEN_B);
      arrange(mac);
      const { code, stdout } = await mac.run([...JOIN_B, "--json"]);
      expect(code, failure).toBe(1);
      expect(joinOf({ stdout }), failure).toMatchObject({
        outcome: "failed",
        reason: expect.stringMatching(/port in use|closed the connection/),
      });
      expect(await mac.config(), failure).toEqual(OLD);
      expect(mac.gatewayNow(), failure).toBe("connected");
    }
  });

  it("says that the worker does not run with its old settings when it cannot be started again, and does no later step", async () => {
    const mac = await running(OLD, BAD);
    mac.onSettings = () => {
      mac.onSettings = () => void (mac.startFails = new Error("port in use"));
    };
    const { code, stderr, stdout } = await mac.run([...JOIN_B, "--user", "--json"]);
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(messageOf(stderr)).toBe(
      "The worker did not join. Its old settings are back, but it does not run with them: port in use. Run simlock daemon start",
    );
    expect(await mac.config()).toEqual(OLD);
  });

  it("names the lease, exits 1 and changes nothing on a worker that holds one, and undoes the write without a restart for a lease that began after it", async () => {
    const mac = await running(OLD, TOKEN_B);
    mac.leases = [{ id: "lse_1" }];
    const files = await mac.files();
    const starts = mac.startedWith.length;
    const held = await mac.run([...JOIN_B, "--start-at-login", "--user", "--json"]);
    expect({ code: held.code, stdout: held.stdout }).toEqual({ code: 1, stdout: "" });
    expect(messageOf(held.stderr)).toContain("it holds 1 lease: lse_1");
    expect(await mac.files()).toEqual(files);
    expect(mac.startedWith).toHaveLength(starts);

    mac.leases = [];
    let after = 0;
    mac.onSettings = () => {
      after = mac.startedWith.length;
      mac.leases = [{ id: "lse_2" }];
    };
    const late = await mac.run([...JOIN_B, "--json"]);
    expect(late.code).toBe(1);
    expect(joinOf(late)?.reason).toContain("lse_2");
    expect(await mac.config()).toEqual(OLD);
    expect(mac.startedWith).toHaveLength(after);
  });

  it("leaves a join as it is without --join and says so, and changes nothing for the join that is already there, also on a worker in use", async () => {
    const mac = await running(OLD, TOKEN_A);
    const left = await mac.run(["setup", "--as", "worker", "--json"]);
    expect(left.code).toBe(0);
    expect(joinOf(left)).toEqual({
      step: "join",
      outcome: "unchanged",
      reason: `This worker stays joined to ${A} (connected)`,
    });
    mac.leases = [{ id: "lse_1" }];
    const again = await mac.run([...JOIN_B.map((word) => (word === B ? A : word)), "--json"]);
    expect(again.code, again.stderr).toBe(0);
    expect(joinOf(again)).toMatchObject({ outcome: "unchanged" });
    expect(await mac.config()).toEqual(OLD);

    const alone = await running(undefined);
    expect(joinOf(await alone.run(["setup", "--as", "worker", "--json"]))).toBeUndefined();
  });

  it("tells a person to update or restart a worker that does not say whether it joined, and puts the old settings back", async () => {
    const mac = await running(OLD, TOKEN_B);
    mac.gateways.set(B, () => undefined);
    const { code, stdout } = await mac.run([...JOIN_B, "--json"]);
    expect(code).toBe(1);
    const reason = joinOf({ stdout })?.reason;
    expect(reason).toContain("does not say whether it joined");
    expect(reason).toMatch(/simlock daemon stop.*simlock daemon start/);
    expect(await mac.config()).toEqual(OLD);
  });

  const RESTART = "run simlock daemon stop, then simlock daemon start, and run setup again";
  const UPDATE = "Update this copy with npm i -g simlock";
  /** why: what a worker of another release answers, by the one protocol it speaks. */
  const refusing = (protocol: number) =>
    new SimlockError("PROTOCOL_VERSION_UNSUPPORTED", "protocol", "No overlap", {
      client: { min: 132, max: 132 },
      daemon: { min: protocol, max: protocol },
      daemonVersion: "x",
    });
  const OLDER = refusing(1);
  const NEWER = refusing(9999);
  const SAME_JOIN = JOIN_B.map((word) => (word === B ? A : word));

  it("names the commands that restart an older worker, or update this copy for a newer one, and changes nothing, for a new join, the join that is there, no join and in a terminal", async () => {
    for (const [refusal, wanted, wrong] of [
      [OLDER, RESTART, UPDATE],
      [NEWER, UPDATE, "daemon stop"],
      // why: a release that says nothing of its protocol must not be told newer or older.
      [Object.assign(refusing(1), { details: {} }), UPDATE, "newer release"],
    ] as const) {
      const mac = await running(OLD, TOKEN_A);
      const files = await mac.files();
      const starts = mac.startedWith.length;
      mac.refuses = refusal;
      for (const argv of [
        JOIN_B,
        SAME_JOIN,
        ["setup", "--as", "worker", "--start-at-login"],
        ["setup", "--as", "worker"],
      ]) {
        const { code, stderr, stdout } = await mac.run([...argv, "--json"]);
        expect(code, argv.join(" ")).toBe(1);
        expect(stdout + stderr, argv.join(" ")).toContain(wanted);
        expect(stdout + stderr, argv.join(" ")).not.toContain(wrong);
        expect(stdout + stderr).not.toContain("No overlap");
      }
      const terminal = new FakeTerminal([[USE, "enter"]]);
      const visit = await mac.run(["setup"], terminal);
      expect({ code: visit.code, stderr: visit.stderr }).toEqual({ code: 1, stderr: "" });
      expect(terminal.asked).toHaveLength(1);
      expect(wordsOf(terminal.screen)).toContain(wanted);
      expect(wordsOf(terminal.screen)).not.toContain(wrong);
      expect(await mac.files()).toEqual(files);
      expect(mac.startedWith).toHaveLength(starts);
    }
  });

  it("gives the same one advice in every step when the start of the worker brings another release", async () => {
    for (const [refusal, wanted, wrong] of [
      [OLDER, RESTART, UPDATE],
      [NEWER, UPDATE, "daemon stop"],
    ] as const) {
      const mac = await running(OLD, TOKEN_A);
      mac.onStart = () => void (mac.refuses = refusal);
      const { code, stderr, stdout } = await mac.run([...SAME_JOIN, "--json"]);
      expect(code).toBe(1);
      const { steps } = JSON.parse(stdout) as { steps: Step[] };
      for (const name of ["machine", "join"]) {
        expect(steps.find(({ step }) => step === name)).toMatchObject({
          outcome: "failed",
          reason: expect.stringContaining(wanted),
        });
      }
      expect(stdout + stderr).not.toContain(wrong);
      expect(stdout + stderr).not.toContain("No overlap");

      const seen = await running(OLD, TOKEN_A);
      seen.onStart = () => void (seen.refuses = refusal);
      const terminal = new FakeTerminal([[USE, "enter"]]);
      expect((await seen.run(["setup"], terminal)).code).toBe(1);
      expect(terminal.asked).toHaveLength(1);
      expect(wordsOf(terminal.screen)).toContain(wanted);
      expect(wordsOf(terminal.screen)).not.toContain("No overlap");
    }
  });

  it("gives that advice too when a join or a change of the service brings another release, and does not tell to start the worker again", async () => {
    const joined = await running(OLD, TOKEN_B);
    joined.onSettings = () => void (joined.onStart = () => void (joined.refuses = NEWER));
    const join = await joined.run([...JOIN_B, "--json"]);
    expect(join.code).toBe(1);
    expect(await joined.config()).toEqual(OLD);
    expect(join.stdout + join.stderr).toContain(UPDATE);
    expect(join.stdout + join.stderr).not.toMatch(/daemon st(art|op)|No overlap/);

    const service = await running(undefined);
    service.onStart = () => void (service.refuses = NEWER);
    const start = await service.run(["setup", "--as", "worker", "--start-at-login", "--json"]);
    expect(start.code).toBe(1);
    const { steps } = JSON.parse(start.stdout) as { steps: Step[] };
    expect(steps[0]).toMatchObject({ outcome: "failed", reason: expect.stringContaining(UPDATE) });
    expect(start.stdout + start.stderr).not.toMatch(/daemon st(art|op)|No overlap/);

    const asked = await running(undefined);
    const terminal = new FakeTerminal([
      [USE, "enter"],
      [START, "1", "enter"],
    ]);
    asked.onStart = () => void (asked.onStart = () => void (asked.refuses = NEWER));
    expect((await asked.run(["setup"], terminal)).code).toBe(1);
    expect(terminal.asked).toHaveLength(2);
    expect(wordsOf(terminal.screen)).toContain(UPDATE);
    expect(wordsOf(terminal.screen)).not.toContain("Choose another way");
  });

  it("names daemon install, and no stop and start, when the service of an older worker starts another copy of Simlock", async () => {
    const mac = await running(undefined);
    expect((await mac.run(["setup", "--as", "worker", "--start-at-login"])).code).toBe(0);
    mac.refuses = OLDER;
    expect((await mac.run(JOIN_B)).stderr).toContain(RESTART);
    mac.main = "/opt/other/simlock/dist/daemon/main.js";
    await mac.put(mac.main);
    const { stderr } = await mac.run(JOIN_B);
    expect(messageOf(stderr)).toContain("run simlock daemon install, and run setup again");
    expect(messageOf(stderr)).not.toContain("daemon stop");
  });

  it("names daemon install for component list --available too when the service of an older worker starts another copy of Simlock", async () => {
    const mac = await running(undefined);
    expect((await mac.run(["setup", "--as", "worker", "--start-at-login"])).code).toBe(0);
    mac.refuses = OLDER;
    const list = ["component", "list", "--available"];
    expect(messageOf((await mac.run(list)).stderr)).toContain("run simlock daemon stop, then");
    mac.main = "/opt/other/simlock/dist/daemon/main.js";
    await mac.put(mac.main);
    const { stderr } = await mac.run(list);
    expect(messageOf(stderr)).toContain("run simlock daemon install, and run this command again");
    expect(messageOf(stderr)).not.toContain("daemon stop");
    mac.definition = () => {
      throw new Error("this copy cannot be a service");
    };
    expect(messageOf((await mac.run(list)).stderr)).toContain("run simlock daemon stop, then");
  });

  it("reads the token from stdin for -, and exits 2, names the flag and changes nothing for a missing or wrong value", async () => {
    const piped = await running(undefined);
    piped.stdin = new FakeStdinLine(`${TOKEN_B}\n`);
    const dash = JOIN_B.map((word) => (word === FILE ? "-" : word));
    const good = await piped.run(dash);
    expect(good.code, good.stderr).toBe(0);
    expect(await piped.config()).toEqual({ gateway: { url: B, token: TOKEN_B } });

    const mac = await running(undefined);
    await mac.put("/work/project/empty", "\n");
    const before = await mac.files();
    const worker = ["setup", "--as", "worker"];
    const wrong: readonly (readonly [readonly string[], string])[] = [
      [[...worker, "--join", B], "--join-token-file"],
      [[...worker, "--join-token-file", FILE], "--join <url>"],
      [[...worker, "--label", "x"], "--label"],
      [["setup", "--join", B, "--join-token-file", FILE], "--as worker"],
      [[...worker, "--join", "https://gateway.example.com", "--join-token-file", FILE], "wss://"],
      [[...worker, "--join", "ws://me:pw@host", "--join-token-file", FILE], "no user name"],
      [[...worker, "--join", B, "--join-token-file", "./none"], "--join-token-file"],
      [[...worker, "--join", B, "--join-token-file", "./empty"], "--join-token-file"],
      [["--token", "-", ...dash], "--join-token-file"],
    ];
    for (const [argv, named] of wrong) {
      const { code, stderr } = await mac.run(argv);
      expect(code, argv.join(" ")).toBe(2);
      expect(messageOf(stderr), argv.join(" ")).toContain(named);
    }
    expect(await mac.files()).toEqual(before);
  });

  it("prints no token in the report, on stderr or in an argument, also one a gateway's reason repeats", async () => {
    for (const token of [BAD, TOKEN_B]) {
      const mac = await running(OLD, token);
      const known = knows(TOKEN_B);
      mac.gateways.set(B, (given, upMs) => {
        const answer = known(given, upMs);
        return answer?.state === "refused" ? { ...answer, reason: `not ${given}` } : answer;
      });
      for (const json of [[], ["--json"]]) {
        const { stderr, stdout } = await mac.run([...JOIN_B, "--user", "--mcp", ...json]);
        const seen = [stdout, stderr, ...mac.toolRuns, ...mac.launchd.commands].join("\n");
        for (const secret of [token, TOKEN_A, "hush-of-the-proxy"]) {
          expect(seen).not.toContain(secret);
        }
      }
    }
  });
});

describe.skipIf(process.platform === "win32")("simlock setup for a gateway in a terminal", () => {
  /** why: the command as the screen shows it, joined and split the way a shell does. */
  const closingCommand = (screen: string): string[] => {
    const [, shown = ""] = screen.split("The same setup in a script\n");
    const [command = ""] = shown.split(/\n {4}(?:It leaves|Put the join)/);
    return command.trim().replaceAll("\\\n", " ").split(/\s+/).slice(1);
  };

  it("joins in use 2 with a token it never shows, asks about agents with no as the default, and its closing command joins the same gateway with a token file", async () => {
    const mac = await macWith(undefined);
    const terminal = new FakeTerminal([
      [USE, "2", "enter"],
      typed(ADDRESS, B),
      typed(TOKEN, TOKEN_B),
      [START, "enter"],
      [AGENTS, "enter"],
    ]);
    const { code, stderr } = await mac.run(["setup"], terminal);
    expect({ code, left: terminal.unanswered }, terminal.screen).toEqual({ code: 0, left: [] });
    expect(terminal.screen).toContain("Joining the gateway  connected");
    expect(terminal.screen).toContain(`connected to ${B}`);
    expect(terminal.screen).toContain("Simlock is ready.");
    expect(terminal.screen).toContain("given, not shown");
    expect([stderr, terminal.screen, ...terminal.asked].join("\n")).not.toContain(TOKEN_B);
    expect(Object.keys(await mac.files()).filter((path) => path.endsWith("SKILL.md"))).toEqual([]);

    const command = closingCommand(terminal.screen);
    expect(command).toEqual([
      "setup",
      "--as",
      "worker",
      "--join",
      B,
      "--join-token-file",
      "./join-token",
      "--start-at-login",
    ]);
    const other = await macWith(undefined);
    await other.put("/work/project/join-token", TOKEN_B);
    expect((await other.run(command)).code).toBe(0);
    expect(await other.config()).toEqual(await mac.config());
    expect(other.gatewayNow()).toBe("connected");
  });

  it("after a failed join tries another token, keeps the new settings, or puts the old ones back, which is the default", async () => {
    const visit = async (...next: readonly ScriptedAnswer[]) => {
      const mac = await running(OLD);
      const terminal = new FakeTerminal([
        [USE, "enter"],
        typed(ADDRESS, B),
        typed(TOKEN, BAD),
        ...next,
        [START, "enter"],
        [AGENTS, "enter"],
      ]);
      const { code } = await mac.run(["setup"], terminal);
      expect(terminal.unanswered, terminal.screen).toEqual([]);
      expect(wordsOf(terminal.screen)).toContain("refused: the gateway does not know this token");
      expect(terminal.screen).not.toContain(BAD);
      return { mac, code, terminal };
    };
    const another = await visit([NEXT, "1", "enter"], typed(TOKEN, TOKEN_B));
    expect(another.code).toBe(0);
    expect(another.mac.gatewayNow()).toBe("connected");
    expect((await another.mac.config())?.gateway).toMatchObject({ url: B, token: TOKEN_B });

    const kept = await visit([NEXT, "2", "enter"]);
    expect(kept.code).toBe(1);
    expect((await kept.mac.config())?.gateway).toMatchObject({ url: B, token: BAD });
    expect(kept.terminal.screen).toContain("not connected yet");
    expect(kept.terminal.screen).toContain("not every step worked");

    const back = await visit([NEXT, "enter"]);
    expect(back.code).toBe(1);
    expect(await back.mac.config()).toEqual(OLD);
    expect(back.mac.gatewayNow()).toBe("connected");
    expect(closingCommand(back.terminal.screen)).not.toContain("--join");
  });

  it("puts the old settings back for Ctrl-C in the wait and at the question after it, and gives the terminal back", async () => {
    const mac = await running(OLD, TOKEN_B);
    const terminal = new FakeTerminal([[USE, "enter"], typed(ADDRESS, B), typed(TOKEN, TOKEN_B)]);
    mac.gateways.set(B, () => {
      queueMicrotask(() => terminal.interrupt());
      return { state: "connecting" };
    });
    expect((await mac.run(["setup"], terminal)).code).toBe(130);
    expect(await mac.config()).toEqual(OLD);
    expect(mac.gatewayNow()).toBe("connected");
    expect(terminal.screen).toContain("Putting the old settings back");
    expect(terminal).toMatchObject({ raw: false, cursorShown: true });

    for (const [question, before] of [
      [ADDRESS, []],
      [TOKEN, [typed(ADDRESS, B)]],
      [NEXT, [typed(ADDRESS, B), typed(TOKEN, BAD)]],
    ] as const) {
      const other = await running(OLD);
      const asked = new FakeTerminal([[USE, "enter"], ...before, [question, "ctrl-c"]]);
      expect((await other.run(["setup"], asked)).code, question).toBe(130);
      expect(asked.unanswered, question).toEqual([]);
      expect(await other.config(), question).toEqual(OLD);
      expect(other.gatewayNow(), question).toBe("connected");
    }
  });

  it("puts the old settings back in time for Ctrl-C at the question after a failed join when the worker hangs from then on", async () => {
    const mac = await running(OLD);
    const terminal = new FakeTerminal([
      [USE, "enter"],
      typed(ADDRESS, B),
      typed(TOKEN, BAD),
      [NEXT, "ctrl-c"],
    ]);
    let writes = 0;
    mac.onSettings = () => {
      writes += 1;
      if (writes === 2) mac.silentFrom = "start";
    };
    const { code, stderr } = await inTime(mac, mac.run(["setup"], terminal), 30_000);
    expect({ code, writes }).toEqual({ code: 1, writes: 2 });
    expect(stderr).toContain("Its old settings are back. The worker had not said that it runs");
    expect(await mac.config()).toEqual(OLD);
    expect(mac.unanswered).toBe(0);
  });

  it("restarts a worker that holds a lease only after a yes, and names the lease", async () => {
    const visit = async (...answers: readonly ScriptedAnswer[]) => {
      const mac = await running(OLD, TOKEN_B);
      mac.leases = [{ id: "lse_1" }];
      const starts = mac.startedWith.length;
      const terminal = new FakeTerminal([
        [USE, "enter"],
        typed(ADDRESS, B),
        typed(TOKEN, TOKEN_B),
        ...answers,
        [START, "enter"],
        [AGENTS, "enter"],
      ]);
      const { code } = await mac.run(["setup"], terminal);
      expect(terminal.unanswered, terminal.screen).toEqual([]);
      expect(terminal.asked.join("\n")).toContain("it holds 1 lease: lse_1");
      return { mac, code, restarts: mac.startedWith.length - starts };
    };
    const no = await visit(["Restart this worker anyway?", "enter"]);
    expect({ code: no.code, restarts: no.restarts }).toEqual({ code: 1, restarts: 0 });
    expect(await no.mac.config()).toEqual(OLD);

    const yes = await visit(["Restart this worker anyway?", "y"]);
    expect({ code: yes.code, restarts: yes.restarts }).toEqual({ code: 0, restarts: 1 });
    expect(yes.mac.gatewayNow()).toBe("connected");
  });

  it("starts from the present join: Enter keeps the address and the token, with no question about a restart though the worker holds a lease, and use 1 leaves the join and says so", async () => {
    const mac = await running(OLD);
    mac.leases = [{ id: "lse_1" }];
    const same = new FakeTerminal([
      [USE, "enter"],
      [ADDRESS, "enter"],
      [TOKEN, "enter"],
      [START, "enter"],
      [AGENTS, "enter"],
    ]);
    expect((await mac.run(["setup"], same)).code, same.screen).toBe(0);
    expect(same.asked.join("\n")).toContain(A);
    expect(same.asked.join("\n")).not.toContain(TOKEN_A);
    expect(await mac.config()).toEqual(OLD);
    mac.leases = [];

    const agents = new FakeTerminal([
      [USE, "1", "enter"],
      [START, "enter"],
      ["Where should your agents find Simlock?", "enter"],
      ["Also connect Simlock's MCP server", "enter"],
    ]);
    expect((await mac.run(["setup"], agents)).code, agents.screen).toBe(0);
    expect(agents.screen).toContain(`This worker stays joined to ${A}`);
    expect(await mac.config()).toEqual(OLD);
  });

  it("takes a pasted address with a slip corrected, and refuses one that is no gateway address", async () => {
    const mac = await macWith(undefined, TOKEN_B, { manager: new FakeServiceManager() });
    const terminal = new FakeTerminal([
      [USE, "2", "enter"],
      [
        ADDRESS,
        "enter",
        ..."nope",
        "enter",
        ...Array(4).fill("backspace"),
        ...` ${B}x`,
        "backspace",
        "enter",
      ],
      [TOKEN, ..."two words", "enter", "ctrl-c"],
    ]);
    expect((await mac.run(["setup"], terminal)).code).toBe(130);
    expect(terminal.unanswered).toEqual([]);
    expect(terminal.screen).toContain(`◇ Gateway address\n│ ${B}\n`);
    expect(await mac.config()).toBeUndefined();
  });
});
