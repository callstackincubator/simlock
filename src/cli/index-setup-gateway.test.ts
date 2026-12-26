import { describe, expect, it } from "vitest";

import { SimlockError } from "../contract/errors/index.js";
import { FakeTerminal, type ScriptedAnswer } from "../ports/host/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import {
  CONFIG,
  LOGIN_PLIST,
  stopAtSilence,
  TestMac,
  USE,
  type Visit,
  WORKER_ID,
} from "./test-setup.js";
import { GATEWAY_CONFIG, GATEWAY_PLIST, TestOwnGateway } from "./test-setup-gateway.js";

const GATEWAY = ["setup", "--as", "gateway"];
const BOTH = ["setup", "--as", "gateway+worker"];
const PUBLIC = "https://gateway.example.com";
const OWN = "ws://127.0.0.1:4700";
const ELSEWHERE = "wss://other.example.com";
const OLD = {
  gateway: { url: ELSEWHERE, token: "slk_other", label: "mini", localLeases: "deny" },
  idle: { shutdownAfterMs: 1234 },
};
const START = "When should Simlock start?";
const AGENTS = "Will agents on this machine lease devices too?";
const REACH = "Will other machines reach this gateway?";
const OPERATOR = "Make an operator token";
const JOIN = "Make a join token";
const typed = (question: string, text: string): ScriptedAnswer => [question, ...text, "enter"];

interface Made {
  readonly secret: string;
  readonly token: { readonly label?: string };
}
interface Report {
  readonly as: string;
  readonly steps: readonly {
    readonly step: string;
    readonly outcome: string;
    readonly reason?: string;
  }[];
  readonly operatorToken?: Made;
  readonly joinToken?: Made;
}
const reportOf = ({ stderr, stdout }: Pick<Visit, "stderr" | "stdout">): Report => {
  expect(stdout, stderr).not.toBe("");
  return JSON.parse(stdout) as Report;
};
const outcomes = (visit: Visit): Record<string, string> =>
  Object.fromEntries(reportOf(visit).steps.map(({ outcome, step }) => [step, outcome]));
const reasonOf = (visit: Visit, name: string): string | undefined =>
  reportOf(visit).steps.find(({ step }) => step === name)?.reason;
const messageOf = (stderr: string): string =>
  (JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}") as { error: { message: string } }).error
    .message;
const wordsOf = (screen: string): string => screen.replaceAll(/\n│?/g, " ").replaceAll(/\s+/g, " ");
const countOf = (text: string, part: string): number => text.split(part).length - 1;

async function machine(
  config?: object,
): Promise<{ readonly mac: TestMac; readonly gateway: TestOwnGateway }> {
  const mac = await TestMac.create();
  mac.gateways.set(ELSEWHERE, (token) =>
    token === "slk_other" ? { state: "connected" } : { state: "refused", reason: "no" },
  );
  if (config !== undefined) await mac.put(CONFIG, JSON.stringify(config));
  return { mac, gateway: new TestOwnGateway(mac) };
}

/** why: a machine whose worker already runs, on what its settings file says. */
async function withWorker(config?: object) {
  const made = await machine(config);
  const first = await made.mac.run(["setup", "--as", "worker"]);
  expect(first.code, first.stderr).toBe(0);
  return made;
}

/** why: every place a person, a log or another process could see a secret in, but the settings file it is for. */
async function seen(mac: TestMac, { stderr, stdout, terminal }: Visit): Promise<string> {
  const { [CONFIG]: _settings, ...files } = await mac.files();
  return [stdout, stderr, terminal.screen, ...terminal.asked, ...mac.toolRuns]
    .concat(mac.launchd.commands, Object.values(files))
    .join("\n");
}

describe.skipIf(process.platform === "win32")("simlock setup --as gateway+worker", () => {
  it("starts both at login on a machine with neither and joins them, with the token in no output, and a second run makes none", async () => {
    const { gateway, mac } = await machine();
    const argv = [...BOTH, "--start-at-login", "--json"];
    const first = await mac.run(argv);
    expect(first.code, first.stdout + first.stderr).toBe(0);
    expect(reportOf(first)).toMatchObject({ as: "gateway+worker" });
    expect(outcomes(first)).toEqual({
      "gateway-service": "done",
      gateway: "done",
      service: "done",
      machine: "done",
      join: "done",
      agents: "skipped",
    });
    expect(mac.gatewayNow()).toBe("connected");
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
    expect(await mac.filesystem.exists(LOGIN_PLIST)).toBe(true);
    expect(gateway.made).toHaveLength(1);
    const [token] = gateway.made;
    expect(token).toMatchObject({ role: "worker", label: "this machine", workerId: WORKER_ID });
    expect(await mac.config()).toEqual({ gateway: { url: OWN, token: token?.secret } });
    expect(await seen(mac, first)).not.toContain("slk_");

    const again = await mac.run(argv);
    expect(again.code, again.stdout).toBe(0);
    expect(outcomes(again)).toMatchObject({
      "gateway-service": "unchanged",
      gateway: "unchanged",
      service: "unchanged",
      join: "unchanged",
    });
    expect(gateway.made).toHaveLength(1);
    expect(gateway.starts).toBe(1);
  });

  it("joins at the gateway's own port, also one that was changed since it started, for which it restarts the gateway first", async () => {
    const fresh = await machine();
    await fresh.mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4810 } }));
    expect((await fresh.mac.run(BOTH)).code).toBe(0);
    expect(await fresh.mac.config()).toMatchObject({ gateway: { url: "ws://127.0.0.1:4810" } });

    const { gateway, mac } = await machine();
    expect((await mac.run(BOTH)).code).toBe(0);
    await mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4811 } }));
    const moved = await mac.run([...BOTH, "--json"]);
    expect(moved.code, moved.stdout).toBe(0);
    expect(gateway.starts).toBe(2);
    expect(reasonOf(moved, "gateway")).toContain("restarted to use its new address");
    expect(await mac.config()).toMatchObject({ gateway: { url: "ws://127.0.0.1:4811" } });
    expect(mac.gatewayNow()).toBe("connected");
    // why: the worker still holds a token this gateway knows, so a second would only be one more to lose.
    expect(gateway.made).toHaveLength(1);
  });

  it("after a refused join revokes the token it made, puts back the worker's raw old settings and its old connection, and leaves the gateway up", async () => {
    for (const before of [OLD, undefined]) {
      const { gateway, mac } = await withWorker(before);
      gateway.takes = false;
      const visit = await mac.run([...BOTH, "--json"]);
      expect(visit.code).toBe(1);
      expect(outcomes(visit)).toMatchObject({ gateway: "done", join: "failed" });
      expect(reasonOf(visit, "join")).toContain("The old settings are back.");
      expect(gateway.made).toHaveLength(1);
      expect(gateway.tokens).toEqual([]);
      expect((await mac.config()) ?? {}).toEqual(before ?? {});
      expect(mac.gatewayNow()).toBe(before === undefined ? undefined : "connected");
      expect(await gateway.running()).toBe(true);
      expect(gateway.calls).not.toContain("stop");
      expect(await seen(mac, visit)).not.toContain(gateway.made[0]?.secret);
    }
  });

  it("does the same for a signal at every point from the making of the token to the end of the wait, and exits 130", async () => {
    const points: Record<
      string,
      (mac: TestMac, gateway: TestOwnGateway, stop: () => void) => void
    > = {
      "when the token is made": (_mac, gateway, stop) => void (gateway.onToken = stop),
      "after the write": (mac, _gateway, stop) => void (mac.onSettings = stop),
      "while the worker stops": (mac, _gateway, stop) =>
        void (mac.onSettings = () => void (mac.onStop = stop)),
      "while the worker starts": (mac, _gateway, stop) =>
        void (mac.onSettings = () => void (mac.onStart = stop)),
      "in the wait": (_mac, gateway, stop) => {
        gateway.takes = false;
        gateway.onWorker = stop;
      },
    };
    for (const [point, arrange] of Object.entries(points)) {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        const { gateway, mac } = await withWorker(OLD);
        let stops = 0;
        arrange(mac, gateway, () => {
          if (stops === 0) mac.signals.emit(signal);
          stops += 1;
        });
        const { code, stdout } = await mac.run([...BOTH, "--json"]);
        const at = `${signal} ${point}`;
        expect(stops, at).toBeGreaterThan(0);
        expect({ code, stdout }, at).toEqual({ code: 130, stdout: "" });
        expect(gateway.made, at).toHaveLength(1);
        expect(gateway.tokens, at).toEqual([]);
        expect(await mac.config(), at).toEqual(OLD);
        expect(mac.gatewayNow(), at).toBe("connected");
        expect(await gateway.running(), at).toBe(true);
      }
    }
  });

  it("replaces the token of this worker that nobody holds any more, and leaves the tokens of others", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run(BOTH)).code).toBe(0);
    const other = gateway.addToken({ role: "worker", label: "mac-mini-2", secret: "slk_mini" });
    await mac.put(CONFIG, "{}");
    const visit = await mac.run([...BOTH, "--json"]);
    expect(visit.code, visit.stdout).toBe(0);
    expect(gateway.tokens.map(({ id }) => id)).toEqual([other.id, "tok_3"]);
    expect(mac.gatewayNow()).toBe("connected");
  });

  it("sends the token of another gateway nowhere, and keeps the worker's label and its other settings", async () => {
    const { gateway, mac } = await withWorker(OLD);
    const visit = await mac.run([...BOTH, "--json"]);
    expect(visit.code, visit.stdout).toBe(0);
    expect(gateway.http.requests.map(({ token }) => token)).not.toContain("slk_other");
    expect(gateway.made).toMatchObject([{ label: "mini" }]);
    expect(await mac.config()).toEqual({
      gateway: { url: OWN, token: gateway.made[0]?.secret, label: "mini" },
      idle: { shutdownAfterMs: 1234 },
    });
    expect(reasonOf(visit, "join")).toContain("gateway.localLeases of the old one is dropped");
  });

  it("names the lease, exits 1 and changes nothing on a worker in use, and still answers for one that is joined", async () => {
    const { gateway, mac } = await withWorker();
    mac.leases = [{ id: "lse_1" }];
    const before = await mac.files();
    const held = await mac.run([...BOTH, "--start-at-login", "--json"]);
    expect({ code: held.code, stdout: held.stdout }).toEqual({ code: 1, stdout: "" });
    expect(messageOf(held.stderr)).toContain("lse_1");
    expect(await mac.files()).toEqual(before);
    expect(gateway.starts).toBe(0);

    mac.leases = [];
    expect((await mac.run(BOTH)).code).toBe(0);
    mac.leases = [{ id: "lse_1" }];
    const joined = await mac.run([...BOTH, "--json"]);
    expect(joined.code, joined.stderr).toBe(0);
    expect(outcomes(joined)).toMatchObject({ join: "unchanged" });
  });

  it("gives --label to the worker and to its token", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run([...BOTH, "--label", "studio"])).code).toBe(0);
    expect(gateway.made).toMatchObject([{ label: "studio" }]);
    expect(await mac.config()).toMatchObject({ gateway: { label: "studio" } });
  });
});

describe.skipIf(process.platform === "win32")("simlock setup --as gateway", () => {
  const ASKED = [
    "--public-url",
    PUBLIC,
    "--new-operator-token",
    "alex",
    "--new-join-token",
    "mini-2",
  ];

  it("checks the address without a token and answers each new secret once, as JSON and on the screen, whose worker command names the token file and not the secret", async () => {
    for (const json of [true, false]) {
      const { gateway, mac } = await machine();
      gateway.answers(`${PUBLIC}/v1/healthz`);
      const visit = await mac.run([...GATEWAY, ...ASKED, ...(json ? ["--json"] : [])]);
      expect(visit.code, visit.stdout + visit.stderr).toBe(0);
      expect(gateway.http.requests).toContainEqual({
        url: `${PUBLIC}/v1/healthz`,
        token: undefined,
      });
      expect(gateway.made).toMatchObject([
        { role: "operator", label: "alex" },
        { role: "worker", label: "mini-2" },
      ]);
      const all = await seen(mac, visit);
      for (const { secret } of gateway.made) {
        expect(countOf(all, secret)).toBe(1);
        expect(visit.stdout).toContain(secret);
      }
      if (json) {
        expect(outcomes(visit)).toEqual({
          "gateway-service": "skipped",
          gateway: "done",
          "public-url": "done",
          agents: "skipped",
          "operator-token": "done",
          "join-token": "done",
        });
        expect(reportOf(visit)).toMatchObject({
          operatorToken: { secret: gateway.made[0]?.secret, token: { label: "alex" } },
          joinToken: { secret: gateway.made[1]?.secret, token: { label: "mini-2" } },
        });
      } else {
        expect(visit.stdout).toContain(
          "simlock setup --as worker --join wss://gateway.example.com --join-token-file ./join-token --label mini-2",
        );
      }
    }
  });

  it("exits 1 for a public address that does not answer, or answers as something else, shows a proxy for it and leaves the gateway and its tokens", async () => {
    for (const answer of [undefined, { status: 502, body: undefined }, { status: 200, body: {} }]) {
      for (const json of [true, false]) {
        const { gateway, mac } = await machine();
        if (answer !== undefined) gateway.answers(`${PUBLIC}/v1/healthz`, answer);
        const visit = await mac.run([...GATEWAY, ...ASKED, ...(json ? ["--json"] : [])]);
        expect(visit.code).toBe(1);
        expect(visit.stdout).toContain(`${PUBLIC} did not answer`);
        expect(json ? visit.stderr : visit.stdout).toContain("reverse_proxy 127.0.0.1:4700");
        if (json)
          expect(outcomes(visit)).toMatchObject({ gateway: "done", "public-url": "failed" });
        expect(await gateway.running()).toBe(true);
        expect(gateway.tokens).toHaveLength(2);
      }
    }
  });

  it("neither restarts nor changes a worker that is there, joined, in use or with a changed folder", async () => {
    const { gateway, mac } = await withWorker(OLD);
    expect((await mac.run(["setup", "--as", "worker", "--start-at-login"])).code).toBe(0);
    mac.leases = [{ id: "lse_1" }];
    mac.shell = { PATH: "/usr/bin", ANDROID_HOME: "/sdk/new" };
    const mine = async () =>
      Object.entries(await mac.files()).filter(
        ([path]) => !path.includes("/gateway/") && path !== GATEWAY_PLIST,
      );
    const before = await mine();
    const starts = mac.startedWith.length;
    const visit = await mac.run([...GATEWAY, "--start-at-login", "--json"]);
    expect(visit.code, visit.stdout).toBe(0);
    expect(await gateway.running()).toBe(true);
    expect(await mine()).toEqual(before);
    expect(mac.startedWith).toHaveLength(starts);
    expect(mac.gatewayNow()).toBe("connected");
  });

  it("exits 2, names the flag and changes nothing for a missing or wrong value, and for a start at boot", async () => {
    const wrong: readonly (readonly [readonly string[], string])[] = [
      [[...GATEWAY, "--start-at-boot"], "--start-at-boot"],
      [[...BOTH, "--start-at-boot"], "--start-at-boot"],
      [[...GATEWAY, "--public-url"], "--public-url"],
      [[...GATEWAY, "--public-url", "http://gateway.example.com"], "--public-url"],
      [[...GATEWAY, "--public-url", "gateway"], "--public-url"],
      [[...GATEWAY, "--public-url", "https://me:pw@gateway.example.com"], "--public-url"],
      [[...GATEWAY, "--public-url", `${PUBLIC}/?a=1`], "--public-url"],
      [[...GATEWAY, "--new-operator-token", " "], "--new-operator-token"],
      [[...GATEWAY, "--new-join-token", "a", "--new-join-token", "b"], "--new-join-token"],
      [["setup", "--as", "worker", "--new-join-token", "a"], "--new-join-token"],
      [["setup", "--public-url", PUBLIC], "--public-url"],
      [[...GATEWAY, "--label", "mini"], "--label"],
      [[...BOTH, "--join", "wss://x", "--join-token-file", "t"], "--join"],
      [["setup", "--as", "gateways"], "--as"],
    ];
    for (const [argv, flag] of wrong) {
      const { gateway, mac } = await machine();
      const before = await mac.files();
      const { code, stderr, stdout } = await mac.run(argv, new FakeTerminal());
      expect({ code, stdout }, argv.join(" ")).toEqual({ code: 2, stdout: "" });
      expect(messageOf(stderr), argv.join(" ")).toContain(flag);
      expect(await mac.files(), argv.join(" ")).toEqual(before);
      expect(gateway.starts, argv.join(" ")).toBe(0);
    }
  });

  it("says why a start at login cannot be set up when nobody is at the screen, and still starts the gateway", async () => {
    const { gateway, mac } = await machine();
    gateway.launchd.atScreen = false;
    const visit = await mac.run([...GATEWAY, "--start-at-login", "--json"]);
    expect(visit.code).toBe(1);
    expect(outcomes(visit)).toMatchObject({ "gateway-service": "failed", gateway: "done" });
    expect(reasonOf(visit, "gateway-service")).toMatch(/log(ged)? in/);
    expect(await gateway.running()).toBe(true);
  });

  it("takes back the tokens it made when a signal comes before they are shown", async () => {
    const { gateway, mac } = await machine();
    gateway.onToken = () => void mac.signals.emit("SIGINT");
    const { code, stdout } = await mac.run([...GATEWAY, ...ASKED.slice(2), "--json"]);
    expect({ code, stdout }).toEqual({ code: 130, stdout: "" });
    expect(gateway.made.length).toBeGreaterThan(0);
    expect(gateway.tokens).toEqual([]);
    expect(await gateway.running()).toBe(true);
  });

  it("gives the one right advice for a gateway of another release, with the commands that reach it, and changes nothing", async () => {
    const refusing = (protocol: number) =>
      new SimlockError("PROTOCOL_VERSION_UNSUPPORTED", "protocol", "No overlap", {
        client: { min: 132, max: 132 },
        daemon: { min: protocol, max: protocol },
        daemonVersion: "x",
      });
    for (const [refusal, wanted, wrong] of [
      [refusing(1), "simlock --gateway daemon stop", "npm i -g simlock"],
      [refusing(9999), "npm i -g simlock", "daemon stop"],
    ] as const) {
      const { gateway, mac } = await withWorker();
      expect((await mac.run(GATEWAY)).code).toBe(0);
      gateway.refuses = refusal;
      const before = await mac.files();
      for (const argv of [GATEWAY, BOTH]) {
        const { code, stderr, stdout } = await mac.run([...argv, "--json"]);
        expect(code, argv.join(" ")).toBe(1);
        expect(stdout + stderr).toContain(wanted);
        expect(stdout + stderr).not.toContain(wrong);
        expect(stdout + stderr).not.toContain("No overlap");
      }
      const terminal = new FakeTerminal([[USE, "3", "enter"]]);
      expect((await mac.run(["setup"], terminal)).code).toBe(1);
      expect(wordsOf(terminal.screen)).toContain(wanted);
      expect(wordsOf(terminal.screen)).not.toContain(wrong);
      expect(await mac.files()).toEqual(before);
    }
  });
});

describe.skipIf(process.platform === "win32")("a gateway that starts again during setup", () => {
  const moveTo = (mac: TestMac, port: number) =>
    mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port } }));

  it("is told as restarted when a start at login is installed under it, answers at its new address in all that follows, and is left running when nothing changes", async () => {
    for (const port of [4700, 4800]) {
      const { gateway, mac } = await machine();
      expect((await mac.run(GATEWAY)).code).toBe(0);
      await moveTo(mac, port);
      const argv = [...GATEWAY, "--start-at-login", "--public-url", PUBLIC, "--json"];
      const visit = await mac.run(argv);
      expect(gateway.starts).toBe(2);
      expect(outcomes(visit)).toMatchObject({ "gateway-service": "done", gateway: "done" });
      expect(reasonOf(visit, "gateway-service")).toBe("The gateway was restarted");
      expect(reasonOf(visit, "gateway")).toBe(
        port === 4700
          ? "It answers at http://127.0.0.1:4700. It was restarted"
          : "It answers at http://127.0.0.1:4800. It was restarted to use its new address, and no longer answers at http://127.0.0.1:4700",
      );
      expect(visit.stderr).toContain(`reverse_proxy 127.0.0.1:${String(port)}`);

      const again = await mac.run(argv);
      expect(outcomes(again)).toMatchObject({
        "gateway-service": "unchanged",
        gateway: "unchanged",
      });
      expect(reasonOf(again, "gateway")).not.toContain("restarted");
      expect(gateway.starts).toBe(2);
    }
  });

  it("is not stopped for a port that another program holds, and the message names the port and how to set another", async () => {
    for (const argv of [[...GATEWAY, "--start-at-login"], BOTH]) {
      const { gateway, mac } = await machine();
      expect((await mac.run(GATEWAY)).code).toBe(0);
      await moveTo(mac, 4800);
      gateway.ports.busy.add(4800);
      const visit = await mac.run([...argv, "--json"]);
      expect(visit.code).toBe(1);
      expect(gateway.calls).not.toContain("stop");
      expect(await gateway.running()).toBe(true);
      expect(visit.stdout).toContain("Another program holds port 4800");
      expect(visit.stdout).toContain("still answers at http://127.0.0.1:4700");
      expect(visit.stdout).toContain("simlock --gateway config set http.port");
    }
  });

  it("is stopped only when its next address is free on the host it will listen on, port 80 included", async () => {
    for (const [http, taken, refused] of [
      [{ port: 80 }, "127.0.0.1:80", true],
      [{ host: "0.0.0.0", port: 4800 }, "0.0.0.0:4800", true],
      [{ host: "::1", port: 4800 }, "::1:4800", true],
      [{ host: "::1", port: 4800 }, "127.0.0.1:4800", false],
      [{ host: "::1", port: 4700 }, "::1:4700", true],
      // why: these the gateway may hold itself, so they are not tried.
      [{ host: "0.0.0.0", port: 4700 }, "0.0.0.0:4700", false],
      [{ host: "::", port: 4700 }, ":::4700", false],
      [{ host: "localhost", port: 4700 }, "localhost:4700", false],
      [{ host: "::ffff:127.0.0.1", port: 4700 }, "::ffff:127.0.0.1:4700", false],
    ] as const) {
      const at = `${JSON.stringify(http)} with ${taken} taken`;
      const { gateway, mac } = await machine();
      expect((await mac.run(GATEWAY)).code).toBe(0);
      await mac.put(GATEWAY_CONFIG, JSON.stringify({ http }));
      gateway.ports.busyOn.add(taken);
      const visit = await mac.run([...BOTH, "--json"]);
      expect(gateway.calls.includes("stop"), at).toBe(!refused);
      if (refused) {
        expect(reasonOf(visit, "gateway"), at).toContain(`holds port ${String(http.port)}`);
        expect(await gateway.running(), at).toBe(true);
      }
    }
    const { gateway, mac } = await machine();
    expect((await mac.run(GATEWAY)).code).toBe(0);
    await moveTo(mac, 80);
    gateway.ports.listen = () => Promise.reject(new Error("listen EACCES"));
    const denied = await mac.run([...BOTH, "--json"]);
    expect(reasonOf(denied, "gateway")).toContain("cannot open (listen EACCES) port 80");
    expect(reasonOf(denied, "gateway")).toContain("config set http.port <port>");
    const nowhere = Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" });
    gateway.ports.listen = () => Promise.reject(nowhere);
    const absent = reasonOf(await mac.run([...BOTH, "--json"]), "gateway");
    expect(absent).toContain("simlock --gateway config set http.host <address>");
    expect(absent).not.toContain("http.port");
    expect(gateway.calls).not.toContain("stop");
  });

  it("is said to be stopped, with the command that starts it, when it does not come up again", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run(GATEWAY)).code).toBe(0);
    await moveTo(mac, 4800);
    gateway.startFails = new Error("EADDRINUSE");
    const visit = await mac.run([...BOTH, "--json"]);
    expect(visit.code).toBe(1);
    expect(reasonOf(visit, "gateway")).toMatch(
      /4700 was stopped, and did not start again: EADDRINUSE.*simlock --gateway daemon start/,
    );
  });
});

describe.skipIf(process.platform === "win32")("a worker that is in its own gateway already", () => {
  const KEYS = { localLeases: "deny", headers: { "x-proxy": "hush" } };

  /** why: the worker joined at this address, and its settings then got the keys a person sets by hand. */
  async function joinedAt(url: string) {
    const made = await machine();
    const { mac } = made;
    expect((await mac.run(BOTH)).code).toBe(0);
    const own = mac.gateways.get(OWN);
    if (own === undefined) throw new Error("No gateway has started");
    mac.gateways.set(url, own);
    const { gateway } = (await mac.config()) as { gateway: object };
    const config = { gateway: { ...gateway, url, ...KEYS } };
    await mac.put(CONFIG, JSON.stringify(config));
    expect((await mac.run(["setup", "--as", "worker"])).code).toBe(0);
    expect(mac.gatewayNow()).toBe("connected");
    return { ...made, config };
  }

  it("keeps its join as it is, with its other gateway settings, when the gateway was stopped, at whatever address it joined, also while it holds a lease", async () => {
    for (const url of ["ws://localhost:4700", "ws://127.0.0.1:4700/", "wss://own.example.com"]) {
      const { config, gateway, mac } = await joinedAt(url);
      await gateway.stop();
      expect(await gateway.running()).toBe(false);
      let writes = 0;
      mac.onSettings = () => void (writes += 1);
      const visit = await mac.run([...BOTH, "--json"]);
      expect(visit.code, visit.stdout).toBe(0);
      expect(outcomes(visit)).toMatchObject({ gateway: "done", join: "unchanged" });
      expect(reasonOf(visit, "join"), url).toBe(`Connected to this machine's gateway at ${url}.`);
      expect(writes, url).toBe(0);
      expect(await mac.config(), url).toEqual(config);
      expect(gateway.made).toHaveLength(1);
    }
    const { gateway, mac } = await joinedAt("ws://localhost:4700");
    await gateway.stop();
    mac.leases = [{ id: "lse_1" }];
    const busy = await mac.run([...BOTH, "--json"]);
    expect(busy.code, busy.stderr).toBe(0);
    expect(outcomes(busy)).toMatchObject({ join: "unchanged" });
  });

  it("follows the gateway to a changed port with its token and its other gateway settings, and says what changed", async () => {
    const { config, gateway, mac } = await joinedAt(OWN);
    await mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4800 } }));
    const visit = await mac.run([...BOTH, "--json"]);
    expect(visit.code, visit.stdout).toBe(0);
    expect(await mac.config()).toEqual({
      gateway: { ...config.gateway, url: "ws://127.0.0.1:4800" },
    });
    const said = reasonOf(visit, "join");
    expect(said).toContain(
      "joined at ws://127.0.0.1:4800 now, and no longer at ws://127.0.0.1:4700",
    );
    expect(said).toContain("Your other gateway settings stay");
    expect(said).not.toMatch(/another gateway|dropped/);
    expect(gateway.made).toHaveLength(1);
  });

  const PROXIED = "wss://own.example.com";

  /** why: a wait of setup is on the clock of the test. */
  async function rerun(mac: TestMac): Promise<Visit> {
    const running = mac.run([...BOTH, "--json"]);
    await advanceUntil(mac.clock, running, { withinMs: 90_000, stepMs: 100 });
    return running;
  }

  const stopWorker = async (mac: TestMac): Promise<void> => {
    expect((await mac.run(["daemon", "stop"])).code).toBe(0);
    expect(await mac.running()).toBe(false);
  };

  it("moves to the gateway's own address with its token when a proxy that was tried first is gone or refuses it, leaves the headers for that proxy behind, and says so", async () => {
    for (const proxy of ["gone", "refuses"]) {
      for (const stopped of ["worker", "gateway", "neither"]) {
        const at = `${proxy}, ${stopped} stopped`;
        const { config, gateway, mac } = await joinedAt(PROXIED);
        if (stopped === "worker") await stopWorker(mac);
        if (stopped === "gateway") await gateway.stop();
        if (proxy === "gone") mac.gateways.delete(PROXIED);
        else mac.gateways.set(PROXIED, () => ({ state: "refused", reason: "HTTP 403" }));
        const visit = await rerun(mac);
        expect(visit.code, `${at} ${visit.stdout}`).toBe(0);
        const { headers: _gone, ...kept } = config.gateway as { headers?: object };
        expect(await mac.config(), at).toEqual({ gateway: { ...kept, url: OWN } });
        expect(gateway.made, at).toHaveLength(1);
        expect(gateway.tokens, at).toHaveLength(1);
        const said = reasonOf(visit, "join");
        expect(said, at).toContain(`no longer at ${PROXIED}`);
        expect(said, at).toContain("gateway.headers is dropped");
        expect(said, at).toContain("Your other gateway settings stay");
      }
    }
  });

  it("keeps a join at an address that works, or works again within the wait, and is not moved when it was stopped", async () => {
    for (const stopped of [true, false]) {
      for (const downFor of [0, 20_000]) {
        const at = `stopped ${String(stopped)}, down for ${String(downFor)}`;
        const { config, gateway, mac } = await joinedAt(PROXIED);
        if (stopped) await stopWorker(mac);
        const own = mac.gateways.get(PROXIED);
        const back = mac.clock.now() + downFor;
        mac.gateways.set(PROXIED, (token, upMs) =>
          mac.clock.now() < back ? { state: "unreachable" } : own?.(token, upMs),
        );
        const visit = await rerun(mac);
        expect(visit.code, `${at} ${visit.stdout}`).toBe(0);
        expect(outcomes(visit), at).toMatchObject({ join: "unchanged" });
        expect(reasonOf(visit, "join"), at).toBe(
          `Connected to this machine's gateway at ${PROXIED}.`,
        );
        expect(await mac.config(), at).toEqual(config);
        expect(gateway.made, at).toHaveLength(1);
      }
    }
  });

  it("is moved off another gateway that its settings name now, which gets no token of this one and gives this one none, whether it runs or not", async () => {
    for (const stopped of [true, false]) {
      for (const takes of [true, false]) {
        const at = `stopped ${String(stopped)}, takes ${String(takes)}`;
        const { gateway, mac } = await joinedAt(OWN);
        // why: this gateway still has a record of the worker, from before it went to the other one.
        gateway.lastSeenAt = mac.clock.now();
        mac.clock.advance(1);
        const other = { gateway: { url: ELSEWHERE, token: "slk_other", ...KEYS } };
        if (stopped) await stopWorker(mac);
        await mac.put(CONFIG, JSON.stringify(other));
        gateway.takes = takes;
        gateway.http.requests.length = 0;
        const visit = await rerun(mac);
        expect(gateway.http.requests.map(({ token }) => token)).not.toContain("slk_other");
        const shown = mac.told.map((line) => line.split(" "));
        const elsewhere = shown.filter(([url]) => url === ELSEWHERE).map(([, token]) => token);
        expect(new Set(elsewhere), at).toEqual(new Set(["slk_other"]));
        if (takes) {
          expect(visit.code, `${at} ${visit.stdout}`).toBe(0);
          expect(outcomes(visit), at).toMatchObject({ join: "done" });
          const said = reasonOf(visit, "join");
          expect(said, at).toContain(`Connected to this machine's gateway at ${OWN}.`);
          expect(said, at).toContain(`leaves the gateway at ${ELSEWHERE}`);
          expect(said, at).toContain("gateway.headers and gateway.localLeases of the old one are");
          expect(await mac.config(), at).toEqual({
            gateway: { url: OWN, token: gateway.made[1]?.secret },
          });
          expect(gateway.tokens.map(({ id }) => id)).toEqual(["tok_2"]);
        } else {
          expect(visit.code, at).toBe(1);
          expect(await mac.config(), at).toEqual(other);
          expect(gateway.tokens, at).toEqual([]);
        }
        expect(mac.gatewayNow(), at).toBe("connected");
      }
    }
  });

  it("is moved when another gateway answers at an address that looks like this one's", async () => {
    for (const stopped of [true, false]) {
      const { gateway, mac } = await joinedAt(OWN);
      if (stopped) await stopWorker(mac);
      const url = "ws://localhost:4700";
      mac.gateways.set(url, (token) =>
        token === "slk_other" ? { state: "connected" } : { state: "refused", reason: "no" },
      );
      await mac.put(CONFIG, JSON.stringify({ gateway: { url, token: "slk_other" } }));
      const visit = await rerun(mac);
      expect(visit.code, visit.stdout).toBe(0);
      expect(reasonOf(visit, "join")).toContain(`leaves the gateway at ${url}`);
      expect(await mac.config()).toEqual({
        gateway: { url: OWN, token: gateway.made[1]?.secret },
      });
    }
  });

  it("keeps the token that its old settings hold when the gateway turns that token away, and names the command that replaces it", async () => {
    const { config, gateway, mac } = await joinedAt(PROXIED);
    mac.gateways.set(PROXIED, () => ({ state: "refused", reason: "HTTP 403" }));
    gateway.takes = false;
    const visit = await rerun(mac);
    expect(visit.code).toBe(1);
    expect(reasonOf(visit, "join")).toContain("simlock --gateway token revoke tok_1");
    expect(await mac.config()).toEqual(config);
    expect(gateway.tokens.map(({ id }) => id)).toEqual(["tok_1"]);
  });

  it("says that it cannot tell whose address the worker had when no token of the worker is left here, keeps local leases closed and names the command that opens them", async () => {
    for (const [url, refuses] of [
      [PROXIED, true],
      ["ws://localhost:4700", true],
      [PROXIED, false],
    ] as const) {
      for (const stopped of [true, false]) {
        const { gateway, mac } = await joinedAt(url);
        gateway.tokens.length = 0;
        const unused = gateway.addToken({ role: "worker", label: "mini", secret: "slk_mini" });
        if (!refuses) mac.gateways.delete(url);
        if (stopped) await stopWorker(mac);
        const visit = await rerun(mac);
        expect(visit.code, visit.stdout).toBe(0);
        expect(reasonOf(visit, "join")).toBe(
          [
            `Connected to this machine's gateway at ${OWN}.`,
            `This worker was joined at ${url}, and joins this machine's gateway at ${OWN} now. Setup cannot tell whether that was this gateway or another one, because this gateway has no record of that join.`,
            "gateway.headers is dropped, because it can hold a secret for the proxy at the old address.",
            'gateway.localLeases stays "deny", so agents on this machine still lease through the gateway. To change that, run simlock --local config set gateway.localLeases allow, then simlock --local daemon restart.',
            `No worker has used ${unused.id} of this gateway yet. If one was made for this worker, take it back with simlock --gateway token revoke <id>.`,
          ].join(" "),
        );
        expect(await mac.config()).toEqual({
          gateway: { url: OWN, token: gateway.made.at(-1)?.secret, localLeases: "deny" },
        });
        const notice = `Waiting up to 60 s for the worker to connect to ${url}`;
        const waits = visit.stderr
          .split("\n")
          .filter((line) => line === JSON.stringify({ notice }));
        expect(waits).toHaveLength(refuses ? 0 : 1);
        expect(visit.stdout).not.toContain("Waiting up to 60 s for the worker");
      }
    }
  });

  it("keeps its settings at a changed port also when its token was revoked, since that address was this gateway's", async () => {
    const { mac, gateway } = await joinedAt(OWN);
    gateway.tokens.length = 0;
    await mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4800 } }));
    const visit = await rerun(mac);
    expect(visit.code, visit.stdout).toBe(0);
    expect(reasonOf(visit, "join")).toContain("Your other gateway settings stay");
    expect(await mac.config()).toMatchObject({ gateway: { url: "ws://127.0.0.1:4800", ...KEYS } });
  });

  it("says that its earlier token here is gone when it does not get away from another gateway", async () => {
    const { gateway, mac } = await joinedAt(OWN);
    await mac.put(CONFIG, JSON.stringify({ gateway: { url: ELSEWHERE, token: "slk_other" } }));
    gateway.takes = false;
    const visit = await rerun(mac);
    expect(visit.code).toBe(1);
    expect(visit.stderr).toContain("The token this worker had on this machine's gateway before");
  });

  interface Link {
    readonly state: "connected" | "unreachable";
    readonly since?: number;
  }

  /** why: `then` answers for the gateway from the look that finds the worker connected, which is the one the join waits for. */
  async function whileLookedFor(
    then: (made: Awaited<ReturnType<typeof joinedAt>>, ms: number) => Link | Link["state"],
  ) {
    const made = await joinedAt(PROXIED);
    const { gateway, mac } = made;
    const own = mac.gateways.get(PROXIED);
    let found: number | undefined;
    gateway.calls.length = 0;
    mac.gateways.set(PROXIED, (token, upMs) => {
      // why: setup reads the tokens once before it joins.
      const joins = gateway.calls.some((call) => call === "tokens");
      const first = joins && found === undefined;
      if (first) found = mac.clock.now();
      const now = found === undefined ? "connected" : then(made, mac.clock.now() - found);
      const link = typeof now === "string" ? { state: now } : now;
      if (first) return own?.(token, upMs);
      return link.state === "connected" ? { ...own?.(token, upMs), ...link } : link;
    });
    const visit = await rerun(mac);
    expect(gateway.calls).not.toContain("revoke");
    expect(gateway.tokens.map(({ id }) => id)).toEqual(["tok_1"]);
    expect(await mac.config()).toEqual(made.config);
    return visit;
  }
  const LOST = "The worker stopped or lost its connection while setup looked for it at the gateway";

  it.each<[string, Parameters<typeof whileLookedFor>[0]]>([
    [
      "is gone",
      ({ mac }) => {
        mac.running = async () => false;
        return "connected";
      },
    ],
    [
      "does not say which one it is",
      ({ mac }) => {
        mac.saysWho = false;
        return "connected";
      },
    ],
    ["is not connected any more", () => "unreachable"],
  ])(
    "keeps its token and its settings when it %s as setup asks the gateway for it",
    async (_how, then) => {
      const visit = await whileLookedFor(then);
      expect(visit.code).toBe(1);
      expect(reasonOf(visit, "join")).toContain(LOST);
    },
  );

  it("keeps its token and its settings when it loses its connection each time between the question to it and the one to the gateway", async () => {
    let droppedAt = -1;
    const visit = await whileLookedFor(({ gateway }, ms) => {
      // why: it is back by the next look, so only a second question in the same look sees it gone.
      gateway.lists = () => {
        droppedAt = ms;
        return false;
      };
      return droppedAt === ms ? "unreachable" : "connected";
    });
    expect(visit.code).toBe(1);
    expect(reasonOf(visit, "join")).toContain(LOST);
  });

  it("is waited for when it comes back late and is listed later still, or when the first look alone takes long", async () => {
    const late = await whileLookedFor(({ gateway }, ms) => {
      gateway.lists = () => ms >= 6_000;
      return ms < 4_900 ? "unreachable" : "connected";
    });
    expect(late.code, late.stdout).toBe(0);
    expect(outcomes(late)).toMatchObject({ join: "unchanged" });

    let looks = 0;
    const slow = await whileLookedFor(({ gateway, mac }) => {
      gateway.lists = () => {
        looks += 1;
        if (looks === 1) mac.clock.advance(6_000);
        return looks > 1;
      };
      return "connected";
    });
    expect(slow.code, slow.stdout).toBe(0);
    expect(outcomes(slow)).toMatchObject({ join: "unchanged" });
  });

  // why: the worker pings every 15 s and ends a silent link at the ping after the one with no answer.
  const DEAD_FOR = 30_000;

  it.each<[string, Parameters<typeof whileLookedFor>[0]]>([
    [
      "says connected on a dead link until its pings find out, and then joins again",
      ({ gateway }, ms) => {
        gateway.lists = () => ms > DEAD_FOR + 2_000;
        if (ms < DEAD_FOR) return "connected";
        return ms < DEAD_FOR + 1_000 ? "unreachable" : { state: "connected", since: ms };
      },
    ],
    [
      "has another connection at a later look each time, and each is too new to be listed",
      ({ gateway }, ms) => {
        gateway.lists = () => ms > 50_000;
        return { state: "connected", since: ms - (ms % 4_000) };
      },
    ],
  ])("keeps its token and its settings when it %s", async (_how, then) => {
    const visit = await whileLookedFor(then);
    expect(visit.code, visit.stdout).toBe(0);
    expect(outcomes(visit)).toMatchObject({ join: "unchanged" });
    expect(visit.stderr).toContain("for this machine's gateway to list the worker");
  });

  it("keeps its token and its settings when the machine sleeps while setup looks for it", async () => {
    let looks = 0;
    const visit = await whileLookedFor(({ gateway, mac }) => {
      gateway.lists = () => {
        looks += 1;
        // why: a question of setup ends after 30 s on this clock, so the sleep is two shorter ones.
        if (looks === 2 || looks === 3) mac.clock.advance(29_000);
        return looks > 4;
      };
      return "connected";
    });
    expect(visit.code, visit.stdout).toBe(0);
    expect(outcomes(visit)).toMatchObject({ join: "unchanged" });
  });

  it("keeps its token and its settings, and is told to restart, when its gateway had this very connection and lists it no more", async () => {
    const visit = await whileLookedFor(({ gateway, mac }) => {
      gateway.lists = () => false;
      gateway.lastSeenAt ??= mac.clock.now();
      return "connected";
    });
    expect(visit.code).toBe(1);
    expect(reasonOf(visit, "join")).toContain("does not have it now");
    expect(reasonOf(visit, "join")).toContain("daemon restart, then simlock setup again");
  });

  it("keeps its token and its settings, and setup fails, when it has another connection each time until the wait ends", async () => {
    const visit = await whileLookedFor(({ gateway }, ms) => {
      gateway.lists = () => false;
      return { state: "connected", since: ms - (ms % 4_000) };
    });
    expect(visit.code).toBe(1);
    expect(reasonOf(visit, "join")).toContain("this machine's gateway does not list it");
  });

  it("is not restarted onto other settings while it holds a lease, and nothing changes", async () => {
    const { gateway, mac } = await joinedAt(OWN);
    const other = { gateway: { url: ELSEWHERE, token: "slk_other" } };
    await mac.put(CONFIG, JSON.stringify(other));
    mac.leases = [{ id: "lse_1" }];
    const starts = mac.startedWith.length;
    const held = await mac.run([...BOTH, "--json"]);
    expect({ code: held.code, stdout: held.stdout }).toEqual({ code: 1, stdout: "" });
    expect(messageOf(held.stderr)).toContain("lse_1");
    expect(mac.startedWith).toHaveLength(starts);
    expect(await mac.config()).toEqual(other);
    expect(gateway.tokens.map(({ id }) => id)).toEqual(["tok_1"]);
  });
});

describe.skipIf(process.platform === "win32")("a token of setup that could be left behind", () => {
  const ASKED = ["--new-operator-token", "alex", "--new-join-token", "mini-2"];

  it("is revoked also when a second signal comes while the first is answered", async () => {
    const { gateway, mac } = await machine();
    gateway.onToken = () => void mac.signals.emit("SIGINT");
    const held: number[] = [];
    gateway.onRevoke = () => {
      // why: with nobody listening the second signal ends the real command here.
      held.push(mac.signals.listenerCount("SIGINT"));
      mac.signals.emit("SIGINT");
    };
    expect((await mac.run([...GATEWAY, ...ASKED])).code).toBe(130);
    expect(held).toHaveLength(2);
    expect(Math.min(...held)).toBeGreaterThan(0);
    expect(gateway.tokens).toEqual([]);
  });

  it("is named with the commands that find and revoke it when the answer of the gateway was lost", async () => {
    for (const [argv, step] of [
      [[...GATEWAY, "--new-operator-token", "alex"], "operator-token"],
      [BOTH, "join"],
    ] as const) {
      const { gateway, mac } = await machine();
      gateway.onToken = () => {
        throw new SimlockError("DAEMON_CONNECTION_LOST", "transport", "closed", {});
      };
      const visit = await mac.run([...argv, "--json"]);
      expect(visit.code).toBe(1);
      expect(gateway.tokens).toHaveLength(1);
      const label = step === "join" ? "this machine" : "alex";
      expect(reasonOf(visit, step)).toContain(`The token ${label} may have been made`);
      expect(reasonOf(visit, step)).toContain("simlock --gateway token list");
      expect(reasonOf(visit, step)).toContain("simlock --gateway token revoke <id>");
    }
  });
});

describe.skipIf(process.platform === "win32")("the wizard with a gateway", () => {
  const closingCommand = (screen: string): string[] => {
    const [, shown = ""] = screen.split("The same setup in a script\n");
    const [command = ""] = shown.split(/\n {4}(?:It leaves|Put the join)|\n\s*\n/);
    return command.trim().replaceAll("\\\n", " ").split(/\s+/).slice(1);
  };
  const visit = async (mac: TestMac, ...answers: readonly ScriptedAnswer[]) => {
    const terminal = new FakeTerminal(answers);
    const { code, stderr, stdout } = await mac.run(["setup"], terminal);
    expect(
      { stderr, left: terminal.unanswered, extra: terminal.unexpected },
      terminal.screen,
    ).toEqual({ stderr: "", left: [], extra: undefined });
    return { code, stderr, stdout, terminal };
  };
  const NO_TOKENS: readonly ScriptedAnswer[] = [
    [OPERATOR, "n"],
    [JOIN, "n"],
  ];

  it("offers the four uses, sets up a gateway alone with each secret on the screen once, and its closing command names the address and the labels and no token, and does the same", async () => {
    const { gateway, mac } = await machine();
    gateway.answers(`${PUBLIC}/v1/healthz`);
    const { code, terminal, ...rest } = await visit(
      mac,
      [USE, "3", "enter"],
      [START, "enter"],
      [REACH, "enter"],
      typed("Public address", PUBLIC),
      [OPERATOR, "enter"],
      typed("Name of the operator token", "alex"),
      [JOIN, "y"],
      typed("Name of the worker", "mini-2"),
      [AGENTS, "enter"],
    );
    expect(code, terminal.screen).toBe(0);
    for (const use of [
      "1. Lease devices to agents on this machine",
      "2. Lease devices to a gateway on another machine",
      "3. Run a gateway",
      "4. Run a gateway, and lease this machine's devices through it",
    ]) {
      expect(terminal.asked[0]).toContain(use);
    }
    expect(gateway.made).toMatchObject([
      { role: "operator", label: "alex" },
      { role: "worker", label: "mini-2" },
    ]);
    for (const { secret } of gateway.made) expect(countOf(terminal.screen, secret)).toBe(1);
    expect(wordsOf(terminal.screen)).toContain("--join wss://gateway.example.com");
    expect(await gateway.running()).toBe(true);
    expect(await mac.running()).toBe(false);
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
    expect(Object.keys(await mac.files()).filter((path) => path.endsWith("SKILL.md"))).toEqual([]);

    const command = closingCommand(terminal.screen);
    expect(command).toEqual([
      ...GATEWAY,
      "--public-url",
      PUBLIC,
      "--new-operator-token",
      "alex",
      "--new-join-token",
      "mini-2",
      "--start-at-login",
    ]);
    expect(rest.stdout).toBe("");
    const other = await machine();
    other.gateway.answers(`${PUBLIC}/v1/healthz`);
    expect((await other.mac.run(command)).code).toBe(0);
    expect(other.gateway.made.map(({ label }) => label)).toEqual(["alex", "mini-2"]);
    expect(await other.mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
  });

  it("sets up both in use 4 without a token on the screen, chooses use 4 and makes none the next time, and its closing command does the same", async () => {
    const { gateway, mac } = await machine();
    const answers: readonly ScriptedAnswer[] = [
      [START, "enter"],
      [REACH, "enter"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    ];
    const first = await visit(mac, [USE, "4", "enter"], ...answers);
    expect(first.code, first.terminal.screen).toBe(0);
    expect(first.terminal.screen).toContain("Joining the gateway  connected");
    expect(first.terminal.screen).toContain("Simlock is ready.");
    expect(mac.gatewayNow()).toBe("connected");
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
    expect(await mac.filesystem.exists(LOGIN_PLIST)).toBe(true);
    expect(await seen(mac, { ...first })).not.toContain("slk_");
    // why: no is the default, so a plain enter installs no skill.
    expect(Object.keys(await mac.files()).filter((path) => path.endsWith("SKILL.md"))).toEqual([]);
    const command = closingCommand(first.terminal.screen);
    expect(command).toEqual([...BOTH, "--start-at-login"]);

    const again = await visit(mac, [USE, "enter"], ...answers);
    expect(again.code, again.terminal.screen).toBe(0);
    expect(mac.gatewayNow()).toBe("connected");
    expect(gateway.made).toHaveLength(1);

    const other = await machine();
    expect((await other.mac.run(command)).code).toBe(0);
    expect(other.mac.gatewayNow()).toBe("connected");
  });

  it("asks in use 4 whether agents here lease too, and a yes sets them up and is in the closing command, which names both services it leaves", async () => {
    const { mac } = await machine();
    const { code, terminal } = await visit(
      mac,
      [USE, "4", "enter"],
      [START, "2", "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "y"],
      ["Where should your agents", "enter"],
      ["Also connect", "n"],
    );
    expect(code, terminal.screen).toBe(0);
    expect(Object.keys(await mac.files()).some((path) => path.endsWith("SKILL.md"))).toBe(true);
    expect(closingCommand(terminal.screen)).toEqual(expect.arrayContaining(["--user", "--no-mcp"]));
    expect(wordsOf(terminal.screen)).toMatch(
      /simlock daemon uninstall and simlock --gateway daemon uninstall/,
    );
  });

  it("after a failed join in use 4 revokes the token, has the old settings back, goes on to the start, keeps the gateway and exits 1", async () => {
    const { gateway, mac } = await withWorker(OLD);
    gateway.takes = false;
    const { code, terminal } = await visit(
      mac,
      [USE, "4", "enter"],
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    );
    expect(code).toBe(1);
    expect(terminal.screen).toContain("This worker did not join");
    expect(terminal.screen).not.toContain("Simlock is ready");
    expect(gateway.made).toHaveLength(1);
    expect(gateway.tokens).toEqual([]);
    expect(await mac.config()).toEqual(OLD);
    expect(mac.gatewayNow()).toBe("connected");
    expect(await gateway.running()).toBe(true);
  });

  it("does the same for Ctrl-C while use 4 joins, and stops there", async () => {
    const { gateway, mac } = await withWorker(OLD);
    const terminal = new FakeTerminal([
      [USE, "4", "enter"],
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
    ]);
    gateway.takes = false;
    let stopped = false;
    gateway.onWorker = () => {
      if (!stopped) terminal.interrupt();
      stopped = true;
    };
    expect((await mac.run(["setup"], terminal)).code).toBe(130);
    expect(stopped).toBe(true);
    expect(gateway.made).toHaveLength(1);
    expect(gateway.tokens).toEqual([]);
    expect(await mac.config()).toEqual(OLD);
    expect(mac.gatewayNow()).toBe("connected");
    expect(await gateway.running()).toBe(true);
  });

  it("asks before it restarts a worker in use for the join, and a no leaves worker and tokens as they were", async () => {
    const { gateway, mac } = await withWorker(OLD);
    mac.leases = [{ id: "lse_1" }];
    const starts = mac.startedWith.length;
    const { code, terminal } = await visit(
      mac,
      [USE, "4", "enter"],
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      ["Restart this worker anyway?", "n"],
      [AGENTS, "enter"],
    );
    expect(code).toBe(1);
    expect(gateway.made).toEqual([]);
    expect(await mac.config()).toEqual(OLD);
    expect(mac.startedWith).toHaveLength(starts);
    expect(wordsOf(terminal.screen)).toContain("This worker keeps the start it has");
  });

  it("says before the answer that it restarts the gateway, and shows only the address the gateway has after it", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run(GATEWAY)).code).toBe(0);
    await mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4800 } }));
    const answers = (start: ScriptedAnswer): readonly ScriptedAnswer[] => [
      [USE, "enter"],
      start,
      [REACH, "y"],
      typed("Public address", PUBLIC),
      ...NO_TOKENS,
      [AGENTS, "enter"],
    ];
    const { terminal } = await visit(mac, ...answers([START, "1", "enter"]));
    const asked = terminal.asked.find((screen) => screen.includes("When you log in"));
    expect(asked).toContain("no password needed; restarts the gateway");
    expect(gateway.starts).toBe(2);
    const { screen } = terminal;
    expect(screen.indexOf("This restarts the gateway")).toBeGreaterThan(0);
    expect(screen.indexOf("This restarts the gateway")).toBeLessThan(
      screen.indexOf("Installing the gateway's service"),
    );
    const after = screen.slice(screen.indexOf(REACH));
    expect(after).toContain("runs at http://127.0.0.1:4800");
    expect(after).toContain("reverse_proxy 127.0.0.1:4800");
    expect(after).not.toContain("4700");

    const kept = await visit(mac, ...answers([START, "enter"]));
    expect(kept.terminal.screen).not.toContain("This restarts the gateway");
    expect(gateway.starts).toBe(2);

    const never = await visit(mac, ...answers([START, "2", "enter"]));
    expect(never.terminal.screen).toContain("This restarts the gateway");
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(false);
    expect(await gateway.running()).toBe(true);
  });

  it("has its start at login back when the gateway does not start without it, and says so truthfully", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run([...GATEWAY, "--start-at-login"])).code).toBe(0);
    gateway.startFails = new Error("no room");
    const started = gateway.launchd.onStart;
    gateway.launchd.onStart = (environment) => {
      gateway.startFails = undefined;
      return started(environment);
    };
    const { code, terminal } = await visit(
      mac,
      [USE, "enter"],
      [START, "2", "enter"],
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    );
    expect(code, terminal.screen).toBe(0);
    expect(wordsOf(terminal.screen)).toContain(
      "The service was not changed The gateway did not start without its login service: no room. The service is back, and the gateway runs with it again. Choose another way",
    );
    expect(wordsOf(terminal.screen)).not.toContain("did not start again");
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
    expect(await gateway.running()).toBe(true);
  });

  it("leaves the gateway running when Ctrl-C comes while its start at login is taken away", async () => {
    const { gateway, mac } = await machine();
    expect((await mac.run([...GATEWAY, "--start-at-login"])).code).toBe(0);
    const stop = gateway.stop.bind(gateway);
    gateway.stop = async () => {
      mac.signals.emit("SIGINT");
      await stop();
    };
    const terminal = new FakeTerminal([
      [USE, "enter"],
      [START, "2", "enter"],
    ]);
    expect((await mac.run(["setup"], terminal)).code, terminal.screen).toBe(130);
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(false);
    expect(await gateway.running()).toBe(true);
  });

  it("offers a gateway alone also beside a worker of another release", async () => {
    const { gateway, mac } = await withWorker();
    expect((await mac.run(GATEWAY)).code).toBe(0);
    mac.refuses = new SimlockError("PROTOCOL_VERSION_UNSUPPORTED", "protocol", "No overlap", {
      client: { min: 132, max: 132 },
      daemon: { min: 1, max: 1 },
      daemonVersion: "x",
    });
    const answers: readonly ScriptedAnswer[] = [
      [USE, "3", "enter"],
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    ];
    expect((await visit(mac, ...answers)).code).toBe(0);
    expect(await gateway.running()).toBe(true);
  });

  it("reports a public address that does not answer, shows the proxy for it, and still finishes with the gateway up", async () => {
    const { gateway, mac } = await machine();
    const { code, terminal } = await visit(
      mac,
      [USE, "3", "enter"],
      [START, "enter"],
      [REACH, "enter"],
      typed("Public address", PUBLIC),
      ...NO_TOKENS,
      [AGENTS, "enter"],
    );
    expect(code).toBe(1);
    expect(terminal.screen).toContain("The public address did not answer");
    expect(terminal.screen).toContain("reverse_proxy 127.0.0.1:4700");
    expect(terminal.screen).toContain("Simlock is set up, but not every step worked.");
    expect(await gateway.running()).toBe(true);
    expect(closingCommand(terminal.screen)).toContain(PUBLIC);
  });

  it("offers a gateway a start at login and none before it, and says why when nobody is at the screen", async () => {
    const { gateway, mac } = await machine();
    gateway.launchd.atScreen = false;
    const { code, terminal } = await visit(
      mac,
      [USE, "3", "enter"],
      [START, "2", "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    );
    expect(code, terminal.screen).toBe(0);
    const start = terminal.asked.find((screen) => screen.includes("Only when you start it"));
    expect(start).toMatch(/When you log in {2}needs you logged in at this Mac's screen/);
    expect(start).not.toContain("before login");
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(false);

    // why: a service that is there may stay, so its choice can be taken, and the reason must still show.
    gateway.launchd.atScreen = true;
    expect((await mac.run([...GATEWAY, "--start-at-login"])).code).toBe(0);
    await gateway.launchd.logOut();
    const there = await visit(mac, [USE, "enter"], [START, "enter"], [REACH, "n"], ...NO_TOKENS, [
      AGENTS,
      "enter",
    ]);
    expect(there.code, there.terminal.screen).toBe(0);
    expect(there.terminal.asked.join("\n")).toMatch(/When you log in {2}needs you logged in/);
    expect(await mac.filesystem.exists(GATEWAY_PLIST)).toBe(true);
  });

  it("leaves a worker beside it alone in use 3, and on a machine with a gateway alone chooses use 3", async () => {
    const { gateway, mac } = await withWorker(OLD);
    mac.leases = [{ id: "lse_1" }];
    const starts = mac.startedWith.length;
    const files = [CONFIG, LOGIN_PLIST];
    const alone: readonly ScriptedAnswer[] = [
      [START, "enter"],
      [REACH, "n"],
      ...NO_TOKENS,
      [AGENTS, "enter"],
    ];
    expect((await visit(mac, [USE, "3", "enter"], ...alone)).code).toBe(0);
    expect(await mac.config()).toEqual(OLD);
    expect(await mac.filesystem.exists(files[1] ?? "")).toBe(false);
    expect(mac.startedWith).toHaveLength(starts);
    expect(await gateway.running()).toBe(true);

    const only = await machine();
    expect((await only.mac.run(GATEWAY)).code).toBe(0);
    expect((await visit(only.mac, [USE, "enter"], ...alone)).code).toBe(0);
    expect(await only.mac.running()).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("a stop while a worker or a gateway hangs", () => {
  const REST: readonly ScriptedAnswer[] = [
    [REACH, "n"],
    [OPERATOR, "n"],
    [JOIN, "n"],
    [AGENTS, "n"],
  ];
  const JOINED = { gateway: { url: ELSEWHERE, token: "slk_other" } };
  /** why: beside a worker, a gateway that has another address at its next start, so setup restarts both. */
  const bothThere = async () => {
    const made = await withWorker(OLD);
    expect((await made.mac.run(GATEWAY)).code).toBe(0);
    await made.mac.put(GATEWAY_CONFIG, JSON.stringify({ http: { port: 4999 } }));
    return made;
  };
  interface Scenario {
    readonly make: () => ReturnType<typeof machine>;
    readonly answers?: readonly ScriptedAnswer[];
    readonly argv?: readonly string[];
    readonly hows: readonly string[];
    readonly hangs: "worker" | "gateway";
  }
  const joinAndUndo: Omit<Scenario, "hows"> = {
    make: async () => {
      const made = await withWorker(JOINED);
      made.mac.gateways.set("wss://refuses.example.com", () => ({ state: "refused" }));
      return made;
    },
    answers: [
      [USE, "2", "enter"],
      typed("Gateway address", "wss://refuses.example.com"),
      typed("Join token", "slk_new"),
      ["What should setup do now?", "enter"],
      [START, "1", "enter"],
      [AGENTS, "n"],
    ],
    hangs: "worker",
  };
  const useBoth: Omit<Scenario, "hangs"> = {
    make: bothThere,
    answers: [[USE, "4", "enter"], [START, "enter"], ...REST],
    hows: ["Ctrl-C"],
  };
  const refused: Pick<Scenario, "hangs" | "make"> = {
    make: async () => {
      const made = await bothThere();
      made.gateway.takes = false;
      return made;
    },
    hangs: "worker",
  };
  const serviceGoes: Scenario = {
    make: async () => {
      const made = await machine();
      expect((await made.mac.run([...GATEWAY, "--start-at-login"])).code).toBe(0);
      return made;
    },
    answers: [[USE, "3", "enter"], [START, "2", "enter"], ...REST],
    hows: ["Ctrl-C", "SIGINT"],
    hangs: "gateway",
  };

  it("lets a restart of a healthy gateway end after Ctrl-C, and does not say that it had not answered", async () => {
    const { gateway, mac } = await bothThere();
    const terminal = new FakeTerminal([[USE, "4", "enter"]]);
    const stop = gateway.stop.bind(gateway);
    gateway.stop = async () => {
      terminal.interrupt();
      await stop();
    };
    expect((await mac.run(["setup"], terminal)).code, terminal.screen).toBe(130);
    expect(terminal.screen).toContain("Stopped. Nothing more was changed.");
    expect(terminal.screen).not.toContain("had not");
    expect(await gateway.running()).toBe(true);
    expect(gateway.url).toBe("http://127.0.0.1:4999");
  });

  const STARTS = {
    worker: "simlock daemon start",
    gateway: "simlock --gateway daemon start",
  };

  /** why: a wait inside a change ends with what became of the change, and every other one with what was silent. */
  function saysHowToCheck(said: string, at: string): void {
    if (said.includes("change under way")) return;
    expect(said, at).toMatch(/To check.*daemon status/);
  }

  async function stopWhenHung(
    { answers, argv: flags = BOTH, hangs, make }: Scenario,
    how: string,
    from: number,
  ) {
    const { gateway, mac } = await make();
    const hung = hangs === "worker" ? mac : gateway;
    hung.dials = 0;
    hung.hangsFrom = from;
    const argv = answers === undefined ? flags : ["setup"];
    const { code, said, silences } = await stopAtSilence(mac, how, {
      argv,
      answers,
      withinMs: 60_000,
    });
    if (silences === 0) return "never silent";
    if (code === "killed") return "killed";
    const at = `${how}, connection ${String(from)}: ${said}`;
    expect([1, 130], at).toContain(code);
    expect(said, at).toMatch(code === 130 ? /Stopped\./ : /The worker did not join/);
    if (answers === undefined && code === 130) saysHowToCheck(said, at);
    // why: any of these left over keeps a real process from ending.
    expect([mac.unanswered, mac.clock.pendingTimerCount], at).toEqual([0, 0]);
    expect(mac.signals.listenerCount("SIGTERM"), at).toBe(0);
    expect((await hung.running()) || said.includes(STARTS[hangs]), at).toBe(true);
    return "ended";
  }

  // why: a hang can begin at any connection, and each is a wait of its own, so every one is tried; that is what takes longer than a usual test here.
  it.each<[string, Scenario]>([
    ["a worker, at a key in a join and its undoing", { ...joinAndUndo, hows: ["Ctrl-C"] }],
    ["a worker, at a signal in a join and its undoing", { ...joinAndUndo, hows: ["SIGTERM"] }],
    ["a worker, at a key in use 4 with a join that fails", { ...useBoth, ...refused }],
    ["a gateway, at a key in use 4", { ...useBoth, hangs: "gateway" }],
    ["a gateway whose service is taken away", serviceGoes],
    ["a worker, at a signal with flags", { make: bothThere, hows: ["SIGTERM"], hangs: "worker" }],
    ["a gateway, at a signal with flags", { make: bothThere, hows: ["SIGTERM"], hangs: "gateway" }],
    [
      "a joined worker, at a signal with flags for it alone",
      {
        make: () => withWorker(JOINED),
        argv: ["setup", "--as", "worker"],
        hows: ["SIGTERM"],
        hangs: "worker",
      },
    ],
    [
      "a joined worker, at a signal with flags for both",
      { make: () => withWorker(JOINED), hows: ["SIGTERM"], hangs: "worker" },
    ],
  ])(
    "ends setup within 60 s from whichever connection on %s hangs, closes every connection, and names the command that starts what is down",
    async (_what, scenario) => {
      for (const how of scenario.hows) {
        const ends: string[] = [];
        for (let from = 1; ; from += 1) {
          const end = await stopWhenHung(scenario, how, from);
          if (end === "never silent") break;
          ends.push(end);
        }
        expect(ends.length, how).toBeGreaterThan(2);
        // why: a signal nobody holds ends the process with no word of what was reached. The wizard's own stop is a key.
        if (scenario.answers === undefined) expect(ends, how).not.toContain("killed");
      }
    },
  );
});
