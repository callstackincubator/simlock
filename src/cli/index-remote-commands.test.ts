import { describe, expect, it, vi } from "vitest";
import { FakeServiceManager } from "../ports/service/index.js";
import { runCli, type CliEnvironment } from "./index.js";
import {
  EMPTY_STATUS,
  detachedGrant,
  fakeClient,
  outputCapture,
  realCliEnvironmentPorts,
} from "./test-index.js";
import { FakeFarm, pushing, type FarmAnswer } from "./test-remote.js";

const URL = "https://farm.example.com";
const AGENT_A = { SIMLOCK_AGENT_ID: "agent-a", SIMLOCK_TOKEN: "slk_t", SIMLOCK_URL: URL };

const lease = (id: string, requesterId: string) => ({
  ...detachedGrant.lease,
  id,
  requesterId,
});

const fault = (code: string, message: string) => Object.assign(new Error(message), { code });

const statusOf = (mode: "worker" | "gateway") => ({
  ...EMPTY_STATUS,
  daemon: { ...EMPTY_STATUS.daemon, mode },
});

const farmAnswers: Record<string, FarmAnswer> = {
  "catalog.get": () => ({ platforms: [] }),
  "device.exec": () => ({ exitCode: 0 }),
  "device.rotate": (payload) => payload,
  "doctor.run": () => ({ findings: [], sources: [] }),
  "events.replay": () => [],
  "identity.get": () => ({ name: "ci-runner", principal: "tok_1", role: "agent", via: "token" }),
  "lease.list": () => ({ leases: [] }),
  "lease.release": (payload) => ({ leaseId: (payload as { leaseId: string }).leaseId }),
  "lease.handover": () => ({
    secret: "slk_handed",
    handover: { id: "hov_1", leaseId: "lse_env", createdAt: 1 },
  }),
  "lease.renew": () => detachedGrant.lease,
  "lease.request": () => detachedGrant,
  "list.get": () => [],
  "status.get": () => EMPTY_STATUS,
  "token.list": () => ({ tokens: [] }),
};

interface Options {
  readonly answers?: Record<string, FarmAnswer>;
  readonly env?: NodeJS.ProcessEnv;
  readonly failure?: Error;
  readonly overrides?: Partial<CliEnvironment>;
  readonly role?: "agent" | "admin";
}

async function remote(argv: readonly string[], options: Options = {}) {
  const farm = new FakeFarm({ ...farmAnswers, ...options.answers }, options.role);
  farm.failure = options.failure;
  const output = outputCapture(realCliEnvironmentPorts(), options.env ?? AGENT_A);
  const local = {
    connectAdmin: vi.fn(async () => fakeClient()),
    connectExistingAdmin: vi.fn(async () => fakeClient()),
    readEventHistory: vi.fn(async () => []),
    runPassthrough: vi.fn(async () => 0),
  };
  const environment = output.environmentWith({
    ...local,
    readStdin: async () => "piped",
    webSocket: farm,
    ...options.overrides,
  });
  const code = await runCli(argv, environment);
  const touchedThisMachine = [
    local.connectAdmin,
    local.connectExistingAdmin,
    local.readEventHistory,
    local.runPassthrough,
  ].some((spy) => spy.mock.calls.length > 0);
  return { code, farm, output, touchedThisMachine };
}

const stderrCode = (stderr: string) =>
  (JSON.parse(stderr.trim().split("\n").at(-1) as string) as { error: { code: string } }).error
    .code;

describe("CLI: commands in remote mode", () => {
  it("doctor on a farm says nothing about the older Node of this machine's own service", async () => {
    const definition = vi.fn(() => Promise.reject(new Error("read this machine's service")));
    const service = {
      manager: new FakeServiceManager({ nodeVersion: "26.13.0" }),
      platform: "darwin" as const,
      user: () => "me",
      checkConfig: async () => {},
      home: "/Users/me",
      windowSettings: async () => [],
      nodeVersion: "26.15.1",
      definition,
    };

    const { code, output } = await remote(["doctor"], { overrides: { service } });

    expect(code).toBe(0);
    expect(output.stderr).toBe("");
    expect(definition).not.toHaveBeenCalled();
  });

  it("tells the caller to update the worker's own machine when a worker reached with a URL is too old for component list --available", async () => {
    const { code, output } = await remote(["component", "list", "--available"], {
      answers: { "component.available": () => fault("UNKNOWN_REQUEST", "Unknown request type") },
      role: "admin",
    });

    expect(code).toBe(2);
    expect(output.stderr).toContain("Update Simlock on that machine with npm i -g simlock");
  });

  it("calls the daemon at the URL a worker, also on a machine that has only a gateway of its own, when component list --available finds another release there", async () => {
    const { output } = await remote(["component", "list", "--available"], {
      answers: { "component.available": () => fault("PROTOCOL_VERSION_UNSUPPORTED", "No overlap") },
      overrides: {
        daemonHome: { role: "gateway", dataDirectory: "/data/gateway", gatewayPresent: true },
      },
      role: "admin",
    });

    expect(output.stderr).toContain("The worker that runs is another release of Simlock");
  });

  it("keeps --url in the install that component list --available gives as an example, so it reaches the worker asked", async () => {
    const row = { estimated: false, fits: true, installBytes: 1, installed: false };
    const { output } = await remote(["component", "list", "--available", "--url", URL], {
      answers: {
        "component.available": () => ({
          platforms: [{ notices: [], platform: "ios", versions: [{ ...row, version: "27.0" }] }],
        }),
      },
      role: "admin",
    });

    expect(output.stdout).toContain(`: simlock --url ${URL} component install ios 27.0\n`);
  });

  it("runs each daemon command on the farm with the token's role, refuses the commands that act on this machine, replays events from the farm, runs simctl and adb as device.exec on the lease of this requester, and notices a lease whose requester is the process", async () => {
    const daemonCommands: [string[], string, string][] = [
      [["status", "--json"], "status.get", "cliVersion"],
      [["lease", "--platform", "ios", "--detach"], "lease.request", "lse_env"],
      [["lease", "renew", "lse_env"], "lease.renew", "lse_env"],
      [["lease", "handover", "lse_env"], "lease.handover", "slk_handed"],
      [["release", "lse_env"], "lease.release", "lse_env"],
      [["list"], "list.get", ""],
      [["catalog"], "catalog.get", ""],
      [["doctor"], "doctor.run", ""],
      [["whoami"], "identity.get", "Via:       token"],
    ];
    for (const [argv, requestType, printed] of daemonCommands) {
      const { code, farm, output, touchedThisMachine } = await remote(argv);
      expect(code, argv.join(" ")).toBe(0);
      expect(farm.requestTypes(), argv.join(" ")).toEqual([requestType]);
      expect(output.stdout, argv.join(" ")).toContain(printed);
      expect(touchedThisMachine, argv.join(" ")).toBe(false);
    }
    const whoami = await remote(["whoami"]);
    expect(whoami.output.stdout).toContain("Name:      ci-runner");

    const forbidden = { "token.list": () => fault("FORBIDDEN", "operator only") };
    const agentTokens = await remote(["token", "list"], { answers: forbidden });
    expect(agentTokens.code).toBe(1);
    expect(stderrCode(agentTokens.output.stderr)).toBe("FORBIDDEN");
    const operatorTokens = await remote(["token", "list"], { role: "admin" });
    expect(operatorTokens.code).toBe(0);
    expect(operatorTokens.farm.requestTypes()).toEqual(["token.list"]);

    const refusals: string[][] = [
      ["daemon", "start"],
      ["daemon", "stop"],
      ["daemon", "restart"],
      ["daemon", "status"],
      ["daemon", "logs"],
      ["daemon", "install"],
      ["daemon", "uninstall"],
      ["config", "set", "a", "b"],
      ["setup"],
    ];
    for (const argv of refusals) {
      const { code, farm, output, touchedThisMachine } = await remote(argv);
      const command = argv.length > 1 && argv[0] !== "setup" ? argv.slice(0, 2) : [argv[0]];
      expect(code, argv.join(" ")).toBe(2);
      expect(output.stderr).toContain(
        `\`simlock ${command.join(" ")}\` acts on this machine; it does not run with --url or SIMLOCK_URL. Run it on the daemon's machine, or unset SIMLOCK_URL.`,
      );
      expect(farm.connections, argv.join(" ")).toHaveLength(0);
      expect(touchedThisMachine).toBe(false);
    }

    const events = await remote(["events", "--since", "1h"]);
    expect(events.code).toBe(0);
    expect(events.farm.requestTypes()).toEqual(["events.replay"]);
    expect(events.touchedThisMachine).toBe(false);
    const unreachable = await remote(["events", "--since", "1h"], {
      failure: new Error("connect ECONNREFUSED"),
    });
    expect(unreachable.code).toBe(1);
    expect(stderrCode(unreachable.output.stderr)).toBe("REMOTE_UNREACHABLE");
    expect(unreachable.touchedThisMachine).toBe(false);

    const baseline = {
      imageTag: undefined,
      mode: "full",
      model: "iPhone 17 Pro",
      name: "warm",
      osVersion: "26.5",
      platform: "ios",
      savedAt: "2026-11-17T10:00:00.000Z",
      version: 3,
      workerId: "w1",
    };
    const baselineList = (mode: "worker" | "gateway") => ({
      "baseline.list": () => ({ baselines: [baseline] }),
      "status.get": () => statusOf(mode),
    });
    const gatewayFarm = await remote(["baseline", "list"], { answers: baselineList("gateway") });
    expect(gatewayFarm.output.stdout).toContain("WORKER");
    expect(gatewayFarm.output.stdout).toContain("w1");
    const workerFarm = await remote(["baseline", "list"], {
      answers: baselineList("worker"),
      overrides: {
        daemonHome: { dataDirectory: "/simlock", gatewayPresent: true, role: "gateway" },
      },
    });
    expect(workerFarm.output.stdout).not.toContain("WORKER");
    const unnamed = await remote(["baseline", "remove", "warm"], {
      answers: {
        ...baselineList("gateway"),
        "baseline.remove": () => fault("BAD_REQUEST", "name the worker"),
      },
    });
    expect(unnamed.code).toBe(2);
    expect(stderrCode(unnamed.output.stderr)).toBe("BAD_REQUEST");
    expect(unnamed.farm.requestTypes()).toEqual(["status.get", "baseline.remove"]);
    const confirm = vi.fn(async () => true);
    const named = await remote(["baseline", "remove", "warm"], {
      answers: {
        ...baselineList("worker"),
        "baseline.remove": () => ({ deletedDevices: [], name: "warm", versions: [3] }),
      },
      overrides: {
        confirm,
        daemonHome: { dataDirectory: "/simlock", gatewayPresent: true, role: "gateway" },
      },
    });
    expect(named.code).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(named.farm.requestTypes()).toEqual(["status.get", "baseline.list", "baseline.remove"]);

    const execOf = (farm: FakeFarm) =>
      farm.requests.filter(({ type }) => type === "device.exec").map(({ payload }) => payload);
    const leasesOf = (...held: [string, string][]) => ({
      "lease.list": () => ({ leases: held.map(([id, requester]) => lease(id, requester)) }),
      "status.get": () => statusOf("worker"),
    });
    const simctl = await remote(["simctl", "listapps"], {
      answers: leasesOf(["lse_a", "agent-a"]),
    });
    expect(simctl.code).toBe(0);
    expect(execOf(simctl.farm)).toEqual([
      { args: ["listapps"], leaseId: "lse_a", output: "bytes", stdin: "", tool: "simctl" },
    ]);
    expect(simctl.touchedThisMachine).toBe(false);
    const adb = await remote(["adb", "--stdin", "shell", "echo"], {
      answers: leasesOf(["lse_a", "agent-a"]),
    });
    expect(execOf(adb.farm)).toEqual([
      { args: ["shell", "echo"], leaseId: "lse_a", output: "bytes", stdin: "piped", tool: "adb" },
    ]);

    const none =
      "No lease is held by agent-a: run `simlock lease` first, or set SIMLOCK_AGENT_ID to the id that holds it";
    const defaults: [string, Parameters<typeof leasesOf>, "agent" | "admin", string][] = [
      ["none", [], "agent", none],
      [
        "two",
        [
          ["lse_a", "agent-a"],
          ["lse_b", "agent-a"],
        ],
        "agent",
        "agent-a holds more than one lease (lse_a, lse_b); pass --lease <id> to name the device you mean",
      ],
      ["another requester's, agent token", [["lse_x", "agent-b"]], "agent", none],
      ["another requester's, operator token", [["lse_x", "agent-b"]], "admin", none],
    ];
    for (const [name, held, role, message] of defaults) {
      for (const argv of [
        ["adb", "shell", "echo"],
        ["rotate", "landscape-left"],
      ]) {
        const refused = await remote(argv, { answers: leasesOf(...held), role });
        expect(refused.code, `${name} ${argv[0]}`).toBe(2);
        expect(refused.output.stderr).toContain(message);
        expect(refused.farm.requestTypes()).toEqual(["lease.list"]);
      }
    }
    const byFlag = await remote(["--url", "https://farm.example.com", "adb", "shell", "echo"], {
      answers: leasesOf(),
    });
    expect(byFlag.output.stderr, "the farm --url named is repeated").toContain(
      "run `simlock --url https://farm.example.com lease` first",
    );
    const rotated = await remote(["rotate", "landscape-left"], {
      answers: leasesOf(["lse_x", "agent-b"], ["lse_a", "agent-a"]),
    });
    expect(rotated.code).toBe(0);
    expect(rotated.farm.requests.at(-1)).toEqual({
      payload: { leaseId: "lse_a", orientation: "landscape_left" },
      type: "device.rotate",
    });
    const named2 = await remote(["adb", "--lease", "lse_x", "shell", "echo"], {
      answers: leasesOf(["lse_a", "agent-a"]),
    });
    expect(named2.farm.requestTypes()).toEqual(["device.exec"]);
    expect(execOf(named2.farm)).toEqual([
      { args: ["shell", "echo"], leaseId: "lse_x", output: "bytes", stdin: "", tool: "adb" },
    ]);

    const noId = { SIMLOCK_TOKEN: "slk_t", SIMLOCK_URL: URL };
    // why: the idle limit is on (an idleDeadline), yet a remote lease's passthrough holds it by lease id, so only the requester notice prints.
    const unnamedRequester = await remote(["lease", "--platform", "ios", "--detach"], {
      env: noId,
      answers: {
        "lease.request": () => ({
          ...detachedGrant,
          lease: { ...detachedGrant.lease, idleDeadline: 1_800_000 },
        }),
      },
    });
    const notices = unnamedRequester.output.stderr.split("\n").filter((line) => line !== "");
    expect(notices).toEqual([
      `{"notice":"no SIMLOCK_AGENT_ID or agent session: this lease's requester is ${String(process.pid)}, this process; set SIMLOCK_AGENT_ID, or pass --lease <lease id>, for later commands to find it"}`,
    ]);
    const named3 = await remote(["lease", "--platform", "ios", "--detach"]);
    expect(named3.output.stderr).toBe("");
    const here = outputCapture(realCliEnvironmentPorts(), {});
    const hereCode = await runCli(
      ["lease", "--platform", "ios", "--detach"],
      here.environmentWith({ connectAdmin: vi.fn(async () => fakeClient()) }),
    );
    expect(hereCode).toBe(0);
    expect(here.stderr).not.toContain("no SIMLOCK_AGENT_ID");
  });

  it("asks a farm for bytes on a remote adb and writes each chunk of both streams through the byte sinks, never as text", async () => {
    const wire = (stream: "stdout" | "stderr", hex: string) => ({
      payload: { chunk: Buffer.from(hex, "hex").toString("base64"), encoding: "base64", stream },
      push: "output",
    });
    const cases: {
      name: string;
      pushes: ReturnType<typeof wire>[];
      stdout: string;
      stderr: string;
    }[] = [
      {
        name: "bytes that are not UTF-8",
        pushes: [wire("stdout", "ff80")],
        stdout: "ff80",
        stderr: "",
      },
      { name: "stderr", pushes: [wire("stderr", "ff")], stdout: "", stderr: "ff" },
      {
        name: "one character split across two chunks",
        pushes: [wire("stdout", "c3"), wire("stdout", "a9")],
        stdout: "c3a9",
        stderr: "",
      },
      { name: "no output", pushes: [], stdout: "", stderr: "" },
    ];
    for (const { name, pushes, stdout, stderr } of cases) {
      const { code, farm, output } = await remote(["adb", "shell", "echo"], {
        answers: {
          "device.exec": () => pushing(pushes, { exitCode: 0 }),
          "lease.list": () => ({ leases: [lease("lse_a", "agent-a")] }),
          "status.get": () => statusOf("worker"),
        },
      });
      expect(code, name).toBe(0);
      const sent = farm.requests.find(({ type }) => type === "device.exec")?.payload;
      expect(sent, name).toEqual({
        args: ["shell", "echo"],
        leaseId: "lse_a",
        output: "bytes",
        stdin: "",
        tool: "adb",
      });
      expect(output.raw.stdout.toString("hex"), name).toBe(stdout);
      expect(output.raw.stderr.toString("hex"), name).toBe(stderr);
    }
  });
});
