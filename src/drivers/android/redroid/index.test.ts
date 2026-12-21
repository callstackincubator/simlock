import { describe, expect, it } from "vitest";

import { advanceUntil } from "../../../test-support/advance-until.js";

import type { VirtualDriverDevice, VirtualSpec } from "../../../driver-api/index.js";
import { FakeClock } from "../../../ports/clock/index.js";
import type { ProcessResult, ProcessRunner } from "../../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../ports/process/testing.js";
import {
  FakeTcpListenerFactory,
  FakeTcpProbe,
  FakeTcpStreamConnector,
} from "../../../ports/tcp/index.js";
import { createRedroidBackend, redroidModule, type RedroidBackendOptions } from "./index.js";
import type { RedroidBackend } from "./index.js";
import { MemoryFilesystem } from "../../../ports/filesystem/index.js";

const spec: VirtualSpec = {
  backend: "redroid",
  model: "Pixel 8",
  osVersion: "34",
  physical: false,
  platform: "android",
};

function backendOver(
  runner: ProcessRunner,
  probe = new FakeTcpProbe(),
  channels: Partial<RedroidBackendOptions> = {},
) {
  return createRedroidBackend({
    ...channels,
    adb: "/sdk/adb",
    adbServerPort: 5038,
    baseEnv: {},
    bootTimeoutMs: 60_000,
    clock: new FakeClock(),
    docker: {},
    idGenerator: { generate: () => "dev1" },
    instanceId: "0123456789abcdef",
    processRunner: runner,
    tcpProbe: probe,
  });
}

const LIST_FORMAT = '{{.Names}} {{.State}} {{.Label "simlock.device"}} {{.Label "simlock.port"}}';
const CONTAINER = "simlock-01234567-dev1";
const IMAGE = "redroid/redroid:14.0.0_64only-240527";
const SERIAL = "127.0.0.1:5700";
const INSPECT_FORMAT = "{{.State.Status}} {{.State.ExitCode}} {{.Image}}";
const PACKAGE = "package:/system/framework/framework-res.apk";
const CREATE_ARGS = [/^create$/, ...Array<RegExp>(19).fill(/.*/)];
/** why: provision reads the image's id back from the container it created, the answer `docker inspect` gives it. */
const inspectCreated: ScriptedProcessExpectation = {
  match: { command: "docker", args: ["inspect", "--format", INSPECT_FORMAT, CONTAINER] },
  stdoutLines: ["created 0 sha256:aa"],
};

describe("an agent leases Redroid: simlock takes a free port of the range, creates a labelled container, starts it, connects adb on simlock's server and waits for boot, then grants serial 127.0.0.1:<port>", () => {
  const grantsTheFirstFreePort = async (): Promise<void> => {
    const runner = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["ps", "-a", "--filter", "label=simlock.backend=redroid", "--format", LIST_FORMAT],
        },
      },
      {
        match: { command: "docker", args: CREATE_ARGS },
        stdoutLines: ["c0ffee"],
      },
      inspectCreated,
      { match: { command: "docker", args: ["start", CONTAINER] }, stdoutLines: [CONTAINER] },
      {
        match: {
          command: "docker",
          args: [
            "inspect",
            "--format",
            "{{.State.Status}} {{.State.ExitCode}} {{.Image}}",
            CONTAINER,
          ],
        },
        stdoutLines: ["running 0 sha256:aa"],
      },
      {
        match: { command: "/sdk/adb", args: ["connect", SERIAL] },
        stdoutLines: [`connected to ${SERIAL}`],
      },
      {
        match: {
          command: "/sdk/adb",
          args: ["-s", SERIAL, "shell", "getprop", "sys.boot_completed"],
        },
        stdoutLines: ["1"],
      },
      {
        match: { command: "/sdk/adb", args: ["-s", SERIAL, "shell", "pm", "path", "android"] },
        stdoutLines: ["package:/system/framework/framework-res.apk"],
      },
    ]);
    const backend = backendOver(runner);

    const created = await backend.provision(spec);
    const ready = await backend.makeReady(created as VirtualDriverDevice, {
      mode: "full",
      purpose: "prepare",
    });

    expect(created.driverData).toStrictEqual({
      container: CONTAINER,
      image: IMAGE,
      imageId: "sha256:aa",
      port: 5700,
      serial: SERIAL,
    });
    expect(ready.address).toBe(SERIAL);
    expect(runner.calls.map((call) => call.args)).toContainEqual([
      "create",
      "--pull",
      "never",
      "--name",
      CONTAINER,
      "--privileged",
      "--label",
      "simlock.instance=0123456789abcdef",
      "--label",
      "simlock.backend=redroid",
      "--label",
      "simlock.device=dev1",
      "--label",
      "simlock.port=5700",
      "-p",
      "127.0.0.1:5700:5555",
      IMAGE,
      "androidboot.redroid_width=1080",
      "androidboot.redroid_height=2400",
      "androidboot.redroid_dpi=420",
    ]);
    const adbCalls = runner.calls.filter((call) => call.command === "/sdk/adb");
    expect(adbCalls.map((call) => call.options.env?.ANDROID_ADB_SERVER_PORT)).toEqual([
      "5038",
      "5038",
      "5038",
    ]);
    // why: an agent is told how long each step takes; none of them is the 0 an unquoted driver gives.
    expect(
      (["provision", "boot", "reclaim"] as const).map((operation) =>
        backend.estimate(operation === "reclaim" ? { clean: "full", operation } : { operation }, {
          ...spec,
        }),
      ),
    ).toEqual([2_000, 10_000, 3_000]);
  };

  const createdCall = (runner: AnsweringRunner): string =>
    runner.calls.find((call) => call.startsWith("docker create")) ?? "";

  const limitCases = [
    { name: "no limit", limits: {}, flags: "-p 127.0.0.1:5700:5555 redroid/redroid" },
    {
      name: "cpus",
      limits: { cpus: 1.5 },
      flags: "-p 127.0.0.1:5700:5555 --cpus 1.5 redroid/redroid",
    },
    {
      name: "memory",
      limits: { memoryMiB: 2048 },
      flags: "-p 127.0.0.1:5700:5555 --memory 2048m redroid/redroid",
    },
    {
      name: "cpus and memory",
      limits: { cpus: 2, memoryMiB: 4096 },
      flags: "-p 127.0.0.1:5700:5555 --cpus 2 --memory 4096m redroid/redroid",
    },
  ];
  const createsWithItsLimits = async (): Promise<void> => {
    for (const { flags, limits } of limitCases) {
      const runner = new AnsweringRunner((call) =>
        call.startsWith("docker inspect") ? { stdout: "created 0 sha256:bb" } : {},
      );

      const created = await backendOver(runner, new FakeTcpProbe(), { limits }).provision(spec);

      expect(createdCall(runner)).toContain(flags);
      expect(created.driverData).toMatchObject({ imageId: "sha256:bb" });
    }
  };

  const failsOnANameClash = async (): Promise<void> => {
    const runner = new AnsweringRunner((call) =>
      call.startsWith("docker create")
        ? {
            code: 1,
            stderr: `Conflict. The container name "/${CONTAINER}" is already in use by container "ab12"`,
          }
        : {},
    );

    await expect(backendOver(runner).provision(spec)).rejects.toThrow(
      `docker create ${CONTAINER} failed: Conflict. The container name "/${CONTAINER}" is already in use`,
    );
    expect(runner.calls.filter((call) => call.startsWith("docker start"))).toEqual([]);

    const removed = new AnsweringRunner((call) =>
      call.startsWith("docker create")
        ? { code: 1, stderr: `Error response from daemon: No such image: ${IMAGE}` }
        : {},
    );
    await expect(backendOver(removed).provision(spec)).rejects.toMatchObject({
      component: "redroid-34",
      name: "RuntimeMissingError",
    });

    const unlisted = new AnsweringRunner((call) =>
      call.startsWith("docker ps") ? { code: 1, stderr: "permission denied" } : {},
    );
    await expect(backendOver(unlisted).provision(spec)).rejects.toThrow(
      "docker ps failed: permission denied",
    );
    expect(unlisted.calls.filter((call) => call.startsWith("docker create"))).toEqual([]);
  };

  const connectingDevice: VirtualDriverDevice = {
    address: SERIAL,
    deviceId: "dev1",
    driverData: {
      container: CONTAINER,
      image: IMAGE,
      imageId: "sha256:aa",
      port: 5700,
      serial: SERIAL,
    },
    physical: false,
  };

  const connectCases = [
    {
      name: "adb connect prints failed to connect with exit 0, so the poll reads no property and the next connect succeeds",
      answer: (call: string, polls: number): Partial<ProcessResult> =>
        call === `adb connect ${SERIAL}` && polls === 1
          ? { stdout: `failed to connect to '${SERIAL}': Connection refused` }
          : call.endsWith("getprop sys.boot_completed")
            ? { stdout: "1\n" }
            : call.endsWith("shell pm path android")
              ? { stdout: PACKAGE }
              : {},
      adbCalls: [
        `adb connect ${SERIAL}`,
        `adb connect ${SERIAL}`,
        `adb -s ${SERIAL} shell getprop sys.boot_completed`,
        `adb -s ${SERIAL} shell pm path android`,
      ],
    },
    {
      name: "the first getprop answers device offline, and the next poll connects again and reads 1",
      answer: (call: string, polls: number): Partial<ProcessResult> =>
        call.endsWith("getprop sys.boot_completed")
          ? polls === 1
            ? { code: 1, stderr: "adb: device offline" }
            : { stdout: "1\n" }
          : call.endsWith("shell pm path android")
            ? { stdout: PACKAGE }
            : {},
      adbCalls: [
        `adb connect ${SERIAL}`,
        `adb -s ${SERIAL} shell getprop sys.boot_completed`,
        `adb connect ${SERIAL}`,
        `adb -s ${SERIAL} shell getprop sys.boot_completed`,
        `adb -s ${SERIAL} shell pm path android`,
      ],
    },
    {
      name: "sys.boot_completed reads 1 before the package manager answers, so the device is not ready until pm path android names the framework",
      answer: (call: string, polls: number): Partial<ProcessResult> =>
        call.endsWith("getprop sys.boot_completed")
          ? { stdout: "1\n" }
          : call.endsWith("shell pm path android")
            ? polls === 1
              ? { code: 1, stderr: "Error: Could not access the Package Manager" }
              : { stdout: PACKAGE }
            : {},
      adbCalls: [
        `adb connect ${SERIAL}`,
        `adb -s ${SERIAL} shell getprop sys.boot_completed`,
        `adb -s ${SERIAL} shell pm path android`,
        `adb connect ${SERIAL}`,
        `adb -s ${SERIAL} shell getprop sys.boot_completed`,
        `adb -s ${SERIAL} shell pm path android`,
      ],
    },
  ];
  const goesOnThroughAFailedConnect = async (): Promise<void> => {
    for (const { adbCalls, answer } of connectCases) {
      let polls = 0;
      const runner = new AnsweringRunner((call) => {
        if (call.startsWith("docker inspect")) return { stdout: "running 0 sha256:aa" };
        if (call === `adb connect ${SERIAL}`) polls += 1;
        return answer(call, polls);
      });
      const clock = new FakeClock();
      const backend = createRedroidBackend({
        adb: "/sdk/adb",
        adbServerPort: 5038,
        baseEnv: {},
        bootTimeoutMs: 60_000,
        clock,
        docker: {},
        idGenerator: { generate: () => "dev1" },
        instanceId: "0123456789abcdef",
        processRunner: runner,
        tcpProbe: new FakeTcpProbe(),
      });

      const outcome = backend.makeReady(connectingDevice, { mode: "full", purpose: "prepare" });
      await advanceUntil(clock, outcome, { stepMs: 1_000, withinMs: 60_000 });

      expect((await outcome).address).toBe(SERIAL);
      expect(runner.calls.filter((call) => call.startsWith("adb "))).toEqual(adbCalls);
      expect(runner.calls.filter((call) => call === `docker rm -f ${CONTAINER}`)).toEqual([]);
    }
  };

  const psRow = (name: string, port: number) => `${name} running other${port} ${port}`;

  const takesAPortNothingHolds = async (): Promise<void> => {
    const attempts = [
      { held: [], listening: [5700], expected: 5701 },
      {
        held: Array.from({ length: 99 }, (_, index) =>
          psRow(`simlock-ffffffff-${index}`, 5700 + index),
        ),
        listening: [],
        expected: 5799,
      },
      {
        held: [psRow("simlock-ffffffff-x", 5700), psRow("simlock-ffffffff-y", 5701)],
        listening: [5702],
        expected: 5703,
      },
    ];
    for (const attempt of attempts) {
      const runner = new ScriptedProcessRunner([
        {
          match: {
            command: "docker",
            args: [
              "ps",
              "-a",
              "--filter",
              "label=simlock.backend=redroid",
              "--format",
              LIST_FORMAT,
            ],
          },
          stdoutLines: attempt.held,
        },
        {
          match: { command: "docker", args: CREATE_ARGS },
          stdoutLines: ["c0ffee"],
        },
        inspectCreated,
      ]);

      const created = await backendOver(runner, new FakeTcpProbe(attempt.listening)).provision(
        spec,
      );

      expect(created.address).toBe(`127.0.0.1:${attempt.expected}`);
    }

    const everyPort = Array.from({ length: 100 }, (_, index) =>
      psRow(`simlock-ffffffff-${index}`, 5700 + index),
    );
    const full = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["ps", "-a", "--filter", "label=simlock.backend=redroid", "--format", LIST_FORMAT],
        },
        stdoutLines: everyPort,
      },
    ]);

    await expect(backendOver(full).provision(spec)).rejects.toThrow(
      "No free Redroid port in 5700-5799",
    );

    // why: I15: two provisions of one backend that overlap read the engine's list before either container exists, unless the second waits for the first's create.
    const made: string[] = [];
    const together = new AnsweringRunner((call) => {
      const port = /--label simlock\.port=(\d+)/.exec(call)?.[1];
      if (call.startsWith("docker create") && port !== undefined) {
        made.push(`c${port} created dev${port} ${port}`);
      }
      if (call.startsWith("docker ps")) return { stdout: made.join("\n") };
      return call.startsWith("docker inspect") ? { stdout: "created 0 sha256:aa" } : {};
    });
    const backend = backendOver(together);

    const both = await Promise.all([backend.provision(spec), backend.provision(spec)]);

    expect(both.map((device) => device.address).sort()).toEqual([
      "127.0.0.1:5700",
      "127.0.0.1:5701",
    ]);
  };

  const bootFailureCases = [
    {
      name: "sys.boot_completed never reaches 1 within the boot timeout",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker inspect") ? { stdout: "running 0 sha256:aa" } : { stdout: "" },
      failure: "Timed out waiting for device to boot: dev1",
    },
    {
      name: "the container exits during the boot",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker inspect") ? { stdout: "exited 137 sha256:aa" } : { stdout: "" },
      failure: "container exited with code 137",
    },
    {
      name: "the engine refuses the port at start",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker start")
          ? { code: 1, stderr: "Bind for 127.0.0.1:5700 failed: port is already allocated" }
          : {},
      failure: "port is already allocated",
    },
    {
      name: "docker inspect cannot read the container",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker inspect")
          ? { code: 1, stderr: "Error: No such object: simlock-01234567-dev1" }
          : { stdout: "" },
      failure: "No such object: simlock-01234567-dev1",
    },
    {
      name: "a recovery boot never reaches 1: the container and its data stay, stopped",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker inspect") ? { stdout: "running 0 sha256:aa" } : { stdout: "" },
      failure: "Timed out waiting for device to boot: dev1",
      purpose: "recover" as const,
    },
    {
      name: "the container exits during a recovery boot: it stays, stopped",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker inspect") ? { stdout: "exited 137 sha256:aa" } : { stdout: "" },
      failure: "container exited with code 137",
      purpose: "recover" as const,
    },
  ];

  const removesWhatItCreated = async (): Promise<void> => {
    for (const { answer, failure, purpose = "prepare" } of bootFailureCases) {
      const runner = new AnsweringRunner(answer);
      const clock = new FakeClock();
      const backend = createRedroidBackend({
        adb: "/sdk/adb",
        adbServerPort: 5038,
        baseEnv: {},
        bootTimeoutMs: 3_000,
        clock,
        docker: {},
        idGenerator: { generate: () => "dev1" },
        instanceId: "0123456789abcdef",
        processRunner: runner,
        tcpProbe: new FakeTcpProbe(),
      });
      const failingDevice: VirtualDriverDevice = {
        address: SERIAL,
        deviceId: "dev1",
        driverData: {
          container: CONTAINER,
          image: IMAGE,
          imageId: "sha256:aa",
          port: 5700,
          serial: SERIAL,
        },
        physical: false,
      };

      const outcome = backend.makeReady(failingDevice, { mode: "full", purpose }).then(
        () => "ready",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      await advanceUntil(clock, outcome, { stepMs: 1_000, withinMs: 60_000 });

      expect(await outcome).toContain(failure);
      // why: safety rule 2: a first boot removes what it created; a recovery leaves the leased container and its data.
      if (purpose === "prepare") {
        expect(runner.calls).toContain(`docker rm -f ${CONTAINER}`);
      } else {
        expect(runner.calls).not.toContain(`docker rm -f ${CONTAINER}`);
        expect(runner.calls.at(-1)).toBe(`docker stop -t 2 ${CONTAINER}`);
      }
    }
  };

  it("takes a free port, creates the labelled container with the operator's limits, connects adb through a refused connect and an offline device, removes the container of a first boot that does not finish and keeps the container of a recovery boot that does not", async () => {
    await grantsTheFirstFreePort();
    await createsWithItsLimits();
    await failsOnANameClash();
    await goesOnThroughAFailedConnect();
    await takesAPortNothingHolds();
    await removesWhatItCreated();
  });

  it("passes android.dnsServers as the redroid_net_ndns count and one redroid_net_dns<n> boot argument per server after the screen's, and none when unset", async () => {
    const createdWith = async (channels: Partial<RedroidBackendOptions>): Promise<string> => {
      const runner = new AnsweringRunner((call) =>
        call.startsWith("docker inspect") ? { stdout: "created 0 sha256:bb" } : {},
      );
      await backendOver(runner, new FakeTcpProbe(), channels).provision(spec);
      return createdCall(runner);
    };
    const screen =
      "androidboot.redroid_width=1080 androidboot.redroid_height=2400 androidboot.redroid_dpi=420";

    expect(await createdWith({ dnsServers: ["10.0.0.53", "fd00::53"] })).toMatch(
      new RegExp(
        `${screen} androidboot.redroid_net_ndns=2 androidboot.redroid_net_dns1=10.0.0.53 androidboot.redroid_net_dns2=fd00::53$`,
      ),
    );
    const unset = await createdWith({});
    expect(unset).toMatch(new RegExp(`${screen}$`));
    expect(unset).not.toContain("redroid_net_");
  });
});

describe("every Redroid engine and probe call carries the bound of I7", () => {
  it("bounds info at 10 s, create, start, inspect, ps and the image check at 30 s, stop at 15 s, rm at 30 s, each adb call at 10 s and the port probe at 1 s", async () => {
    const probed: (number | undefined)[] = [];
    class RecordingProbe extends FakeTcpProbe {
      override async isListening(port: number, timeoutMs?: number): Promise<boolean> {
        probed.push(timeoutMs);
        return await super.isListening(port);
      }
    }
    const runner = new AnsweringRunner((call) =>
      call.startsWith("docker inspect")
        ? { stdout: "running 0 sha256:aa" }
        : call.endsWith("getprop sys.boot_completed")
          ? { stdout: "1\n" }
          : call.endsWith("shell pm path android")
            ? { stdout: PACKAGE }
            : call.startsWith("docker info")
              ? { stdout: "linux aarch64" }
              : {},
    );
    const backend = backendOver(runner, new RecordingProbe());

    const created = await backend.provision(spec);
    await backend.makeReady(created as VirtualDriverDevice, { mode: "full", purpose: "prepare" });
    await backend.listCatalog();
    await backend.listManaged();
    await backend.check?.();
    await backend.destroy(created as VirtualDriverDevice);

    const bound = (prefix: string): (number | undefined)[] =>
      [...runner.timeouts].filter(([call]) => call.startsWith(prefix)).map(([, ms]) => ms);
    expect({
      adb: [...new Set(bound("adb "))],
      create: bound("docker create"),
      imageInspect: [...new Set(bound("docker image inspect"))],
      info: bound("docker info"),
      inspect: bound("docker inspect"),
      ps: [...new Set(bound("docker ps"))],
      rm: bound("docker rm"),
      start: bound("docker start"),
      stop: bound("docker stop"),
    }).toStrictEqual({
      adb: [10_000],
      create: [30_000],
      imageInspect: [30_000],
      info: [10_000],
      inspect: [30_000],
      ps: [30_000],
      rm: [30_000],
      start: [30_000],
      stop: [15_000],
    });
    expect([...new Set(probed)]).toStrictEqual([1_000]);
  });
});

/** why: answers each call from the test's own function, so a boot of many polls needs no script of its length. */
class AnsweringRunner implements ProcessRunner {
  readonly calls: string[] = [];
  /** why: the bound each call carried, by the call's own text. */
  readonly timeouts = new Map<string, number | undefined>();

  constructor(private readonly answer: (call: string) => Partial<ProcessResult>) {}

  async run(
    command: string,
    args: readonly string[],
    options?: { readonly timeoutMs?: number },
  ): Promise<ProcessResult> {
    const call = `${command === "/sdk/adb" ? "adb" : command} ${args.join(" ")}`;
    this.calls.push(call);
    this.timeouts.set(call, options?.timeoutMs);
    return { code: 0, stderr: "", stdout: "", ...this.answer(call) };
  }

  spawn(): never {
    throw new Error("the Redroid backend spawns nothing");
  }

  spawnStreaming(): never {
    throw new Error("the Redroid backend streams nothing");
  }
}

describe("a Redroid lease ends: simlock disconnects adb, stops the container and removes it, and a shutdown stops it and keeps it", () => {
  const device: VirtualDriverDevice = {
    address: SERIAL,
    deviceId: "dev1",
    driverData: {
      container: CONTAINER,
      image: IMAGE,
      imageId: "sha256:aa",
      port: 5700,
      serial: SERIAL,
    },
    physical: false,
  };
  const engineDownStderr =
    "Cannot connect to the Docker daemon at unix:///c.sock. Is the docker daemon running?\n";

  const cases: readonly {
    readonly name: string;
    readonly answer: (call: string) => Partial<ProcessResult>;
    readonly failure?: string;
  }[] = [
    { name: "a running container", answer: (): Partial<ProcessResult> => ({}) },
    {
      name: "a remove the engine refuses fails the destroy, so the device is not recorded deleted",
      answer: (call) =>
        call.startsWith("docker rm")
          ? { code: 1, stderr: "Error response from daemon: cannot remove container: busy" }
          : {},
      failure: `docker rm ${CONTAINER} failed: Error response from daemon: cannot remove container: busy`,
    },
    {
      name: "a container the engine no longer has",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("docker stop")
          ? { code: 1, stderr: `Error response from daemon: No such container: ${CONTAINER}` }
          : {},
    },
    {
      name: "a serial adb no longer knows",
      answer: (call: string): Partial<ProcessResult> =>
        call.startsWith("adb disconnect")
          ? { code: 1, stderr: `error: no such device '${SERIAL}'` }
          : {},
    },
  ];

  const destroysEach = async (): Promise<void> => {
    for (const { answer, failure, name } of cases) {
      const runner = new AnsweringRunner(answer);
      const backend = backendOver(runner);

      if (failure === undefined) await backend.destroy(device);
      else await expect(backend.destroy(device), name).rejects.toThrow(failure);

      expect(runner.calls, name).toEqual([
        `adb disconnect ${SERIAL}`,
        `docker stop -t 2 ${CONTAINER}`,
        `docker rm -f ${CONTAINER}`,
      ]);
    }
  };

  const shutsDownAndKeepsTheContainer = async (): Promise<void> => {
    const runner = new AnsweringRunner(() => ({}));

    await backendOver(runner).shutdown(device);

    expect(runner.calls).toEqual([`adb disconnect ${SERIAL}`, `docker stop -t 2 ${CONTAINER}`]);
  };

  const refusesWithTheEnginesWords = async (): Promise<void> => {
    const refused = new AnsweringRunner((call) =>
      call.startsWith("docker stop")
        ? { code: 1, stderr: "Error response from daemon: permission denied\n" }
        : {},
    );
    await expect(backendOver(refused).shutdown(device)).rejects.toThrow(
      `docker stop ${CONTAINER} failed: Error response from daemon: permission denied`,
    );

    // why: Docker 28 and Docker 29 word an engine that does not answer differently, and a unix socket and a tcp host differ again.
    for (const stderr of [
      engineDownStderr,
      "failed to connect to the docker API at unix:///c.sock; check if the path is correct and if the daemon is running: dial unix /c.sock: connect: no such file or directory\n",
      "failed to connect to the docker API at tcp://10.0.0.5:2375; check if the path is correct and if the daemon is running: dial tcp 10.0.0.5:2375: connect: connection refused\n",
    ]) {
      const engineDown = new AnsweringRunner((call) =>
        call.startsWith("docker stop") ? { code: 1, stderr } : {},
      );
      await expect(backendOver(engineDown).shutdown(device), stderr).rejects.toMatchObject({
        name: "BackendRejectedError",
        reason: "engine-unreachable",
      });
    }
  };

  it("destroys after disconnecting and stopping, fails a destroy the engine refuses, shuts down without removing the container, and refuses a shutdown with the engine's words or as an unreachable engine in either wording", async () => {
    await destroysEach();
    await shutsDownAndKeepsTheContainer();
    await refusesWithTheEnginesWords();
  });
});

describe("Redroid's resolveSpec with an image tag refuses one the request names, falls through for the worker's default tag, and picks the installed API level without one", () => {
  const inspect = (tag: string, installed: boolean) => ({
    match: {
      command: "docker",
      args: ["image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
    },
    ...(installed
      ? { stdoutLines: ["sha256:0a61 674553971"] }
      : {
          result: {
            code: 1,
            stderr: `Error response from daemon: No such image: redroid/redroid:${tag}\n`,
            stdout: "",
          },
        }),
  });
  const request = { model: "Pixel 8", platform: "android" } as const;

  it("answers BAD_REQUEST's error for a named tag, a missing runtime with no component for the default tag, and the highest installed level otherwise", async () => {
    await expect(
      backendOver(new ScriptedProcessRunner([])).resolveSpec({
        ...request,
        imageTag: "google_apis",
      }),
    ).rejects.toMatchObject({
      message: "android lease requests do not take an image tag on redroid",
      name: "UnsupportedRequestOptionError",
    });

    await expect(
      backendOver(new ScriptedProcessRunner([])).resolveSpec({
        ...request,
        defaultTag: true,
        imageTag: "google_apis",
      }),
    ).rejects.toMatchObject({ downloadable: false, name: "RuntimeMissingError" });
    const thrown = await backendOver(new ScriptedProcessRunner([]))
      .resolveSpec({ ...request, defaultTag: true, imageTag: "google_apis" })
      .catch((error: unknown) => error);
    expect(thrown).toMatchObject({ component: undefined, downloadable: false });

    for (const model of ["Nokia 3310", "Television (4K)", "tv_1080p"]) {
      await expect(
        backendOver(new ScriptedProcessRunner([])).resolveSpec({ ...request, model }),
        model,
      ).rejects.toMatchObject({ model, name: "UnknownModelError", platform: "android" });
    }

    const installed = (): ScriptedProcessRunner =>
      new ScriptedProcessRunner([
        inspect("12.0.0_64only-240527", false),
        inspect("13.0.0_64only-240527", false),
        inspect("14.0.0_64only-240527", true),
        inspect("15.0.0_64only-250627", true),
      ]);
    await expect(
      backendOver(installed()).resolveSpec({ ...request, osVersion: "constructor" }),
    ).rejects.toMatchObject({ component: undefined, name: "RuntimeMissingError" });
    const installedFrom34 = installed();
    await expect(backendOver(installedFrom34).resolveSpec(request)).resolves.toEqual({
      backend: "redroid",
      model: "Pixel 8",
      osVersion: "35",
      physical: false,
      platform: "android",
    });
  });
});

describe("a Redroid device booted again answers at the serial it was granted", () => {
  const device: VirtualDriverDevice = {
    address: "127.0.0.1:5701",
    deviceId: "dev1",
    driverData: { container: CONTAINER, image: IMAGE, port: 5701, serial: "127.0.0.1:5701" },
    physical: false,
  };

  const cases = [
    {
      name: "a recovery stops the container and starts it again, then waits for the boot at the stored port",
      purpose: "recover" as const,
      calls: [
        "adb disconnect 127.0.0.1:5701",
        `docker stop -t 2 ${CONTAINER}`,
        `docker start ${CONTAINER}`,
        `docker inspect --format {{.State.Status}} {{.State.ExitCode}} {{.Image}} ${CONTAINER}`,
        "adb connect 127.0.0.1:5701",
        "adb -s 127.0.0.1:5701 shell getprop sys.boot_completed",
        "adb -s 127.0.0.1:5701 shell pm path android",
      ],
    },
    {
      name: "a first boot starts the created container without stopping it",
      purpose: "prepare" as const,
      calls: [
        `docker start ${CONTAINER}`,
        `docker inspect --format {{.State.Status}} {{.State.ExitCode}} {{.Image}} ${CONTAINER}`,
        "adb connect 127.0.0.1:5701",
        "adb -s 127.0.0.1:5701 shell getprop sys.boot_completed",
        "adb -s 127.0.0.1:5701 shell pm path android",
      ],
    },
  ];

  it("stops a container that stopped answering before a recovery starts it again, starts a created one as it is, and waits for the boot at the stored port", async () => {
    for (const { calls, name, purpose } of cases) {
      const runner = new AnsweringRunner((call) =>
        call.endsWith("getprop sys.boot_completed")
          ? { stdout: "1\n" }
          : call.endsWith("shell pm path android")
            ? { stdout: PACKAGE }
            : call.startsWith("docker inspect")
              ? { stdout: "running 0 sha256:aa" }
              : {},
      );

      const ready = await backendOver(runner).makeReady(device, { mode: "full", purpose });

      expect(runner.calls, name).toEqual(calls);
      expect(ready.address, name).toBe("127.0.0.1:5701");
    }
  });
});

describe("after a daemon restart the Redroid backend lists the containers labelled with this instance and connects adb to the running ones", () => {
  it("reports a running container as running at its port, a stopped one as stopped, and asks the engine for this instance's containers only", async () => {
    const runner = new AnsweringRunner((call) => {
      if (call.startsWith("docker ps")) {
        return {
          stdout: [`${CONTAINER} running dev1 5700`, "simlock-01234567-dev2 exited dev2 5701"].join(
            "\n",
          ),
        };
      }
      if (call === `adb connect ${SERIAL}`) return { stdout: `connected to ${SERIAL}` };
      return {};
    });

    const reality = await backendOver(runner).listManaged();

    expect(runner.calls[0]).toBe(
      `docker ps -a --filter label=simlock.instance=0123456789abcdef --filter label=simlock.backend=redroid --format ${LIST_FORMAT}`,
    );
    expect(runner.calls).toContain(`adb connect ${SERIAL}`);
    expect(runner.calls).not.toContain("adb connect 127.0.0.1:5701");
    expect(reality.devices).toEqual([
      {
        address: "",
        backend: "redroid",
        deviceId: "dev1",
        driverData: { container: CONTAINER, image: "", imageId: "", port: 5700, serial: SERIAL },
        runState: "running",
      },
      {
        address: "",
        backend: "redroid",
        deviceId: "dev2",
        driverData: {
          container: "simlock-01234567-dev2",
          image: "",
          imageId: "",
          port: 5701,
          serial: "127.0.0.1:5701",
        },
        runState: "stopped",
      },
    ]);
    expect(reality.processes).toEqual([]);
  });
});

describe("the health monitor sees a Redroid device as running only when its container runs and its serial is a device on simlock's server", () => {
  const cases = [
    {
      name: "a serial that is a device",
      devices: `${SERIAL}\tdevice`,
      connect: "",
      expected: "running",
      connected: false,
    },
    {
      name: "a serial that dropped off and connects again",
      devices: "",
      connect: `connected to ${SERIAL}`,
      expected: "running",
      connected: true,
    },
    {
      name: "a serial that dropped off and does not connect",
      devices: "",
      connect: `failed to connect to '${SERIAL}': Connection refused`,
      expected: "stopped",
      connected: true,
    },
    {
      name: "a serial that dropped off and adb answers nothing",
      devices: "",
      connect: "",
      expected: "stopped",
      connected: true,
    },
    {
      name: "a serial that is offline",
      devices: `${SERIAL}\toffline`,
      connect: "",
      expected: "transitioning",
      connected: false,
    },
  ];

  it("reports a running container's serial as running when it is a device or connects again, transitioning when offline, and stopped when it does not connect", async () => {
    for (const { connect, connected, devices, expected, name } of cases) {
      const runner = new AnsweringRunner((call) => {
        if (call.startsWith("docker ps")) return { stdout: `${CONTAINER} running dev1 5700` };
        if (call === "adb devices") return { stdout: `List of devices attached\n${devices}\n\n` };
        if (call === `adb connect ${SERIAL}`) return { stdout: connect };
        return {};
      });

      const reality = await backendOver(runner).listManaged();

      expect(
        reality.devices.map((device) => device.runState),
        name,
      ).toEqual([expected]);
      expect(runner.calls.includes(`adb connect ${SERIAL}`), name).toBe(connected);
    }
  });
});

describe("a worker with Redroid lists the phone and tablet library profiles and the API levels whose images are installed", () => {
  const absent = (tag: string) => ({
    match: {
      command: "docker",
      args: ["image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
    },
    result: { code: 1, stderr: `Error response from daemon: No such image: ${tag}\n`, stdout: "" },
  });
  const present = (tag: string) => ({
    match: {
      command: "docker",
      args: ["image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
    },
    stdoutLines: ["sha256:0a61 674553971"],
  });
  const TAGS = [
    "12.0.0_64only-240527",
    "13.0.0_64only-240527",
    "14.0.0_64only-240527",
    "15.0.0_64only-250627",
  ];

  const cases = [
    { name: "image redroid-34 installed", installed: ["34"], runtimes: ["34"], fits: ["34"] },
    { name: "no image installed", installed: [], runtimes: [], fits: [] },
    {
      name: "every image installed, so a profile takes only the levels from its minimum",
      installed: ["31", "33", "34", "35"],
      runtimes: ["31", "33", "34", "35"],
      fits: ["34", "35"],
    },
  ];

  it("offers the phone and tablet profiles and the installed levels, each profile only the levels from its minimum", async () => {
    for (const { fits, installed, name, runtimes } of cases) {
      const runner = new ScriptedProcessRunner(
        TAGS.map((tag, index) =>
          installed.includes(["31", "33", "34", "35"][index]!) ? present(tag) : absent(tag),
        ),
      );

      const catalog = await backendOver(runner).listCatalog();

      expect(catalog.runtimes, name).toEqual(runtimes);
      expect(catalog.defaultRuntime, name).toBe(runtimes.at(-1));
      expect(catalog.modelRuntimes["Pixel 8"], name).toEqual(fits);
      expect(catalog.models, name).toEqual(
        expect.arrayContaining(["Pixel 8", "Pixel 9 Pro XL", "Medium Phone", "Medium Tablet"]),
      );
      expect(catalog.models, name).not.toEqual(expect.arrayContaining(["Television (1080p)"]));
      expect([...new Set(Object.values(catalog.modelClasses))].sort(), name).toEqual([
        "phone",
        "tablet",
      ]);
      expect(catalog.modelClasses["Medium Tablet"], name).toBe("tablet");
      expect(catalog.modelAliases["Pixel 8"], name).toEqual(["pixel_8"]);
    }
  });
});

describe("a Redroid device cannot be saved as a baseline", () => {
  it("is refused with the words that name the emulator to lease instead", () => {
    expect(redroidModule.saveRefusal).toBe(
      "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one",
    );
  });
});

describe("a Redroid lease's commands, screen, input and tunnels work through simlock's adb server: the lease environment names the server port; passthrough is scoped to the serial and refuses emu", () => {
  const leased = {
    address: SERIAL,
    backend: "redroid",
    deviceId: "dev1",
    driverData: {
      container: CONTAINER,
      image: IMAGE,
      imageId: "sha256:aa",
      port: 5700,
      serial: SERIAL,
    },
    physical: false,
  } as const satisfies VirtualDriverDevice;
  const adbFor = (args: readonly string[]) =>
    backendOver(new ScriptedProcessRunner([])).passthrough?.("adb", leased, args);

  it("names the server port in the lease environment, scopes adb to the serial, refuses emu and a command naming another device, and aims the screen and the input at that serial on that server", async () => {
    const backend = backendOver(new ScriptedProcessRunner([]));

    expect(backend.leaseEnvironment(leased)).toEqual({ ANDROID_ADB_SERVER_PORT: "5038" });
    await expect(adbFor(["shell", "getprop"])).resolves.toEqual({
      args: ["-P", "5038", "-s", SERIAL, "shell", "getprop"],
      command: "/sdk/adb",
      env: { ANDROID_ADB_SERVER_PORT: "5038" },
    });
    await expect(adbFor(["-s", SERIAL, "shell", "id"])).resolves.toMatchObject({
      args: ["-P", "5038", "-s", SERIAL, "shell", "id"],
    });
    await expect(adbFor(["-s", "127.0.0.1:5701", "shell", "id"])).rejects.toThrow(
      /names device -s 127\.0\.0\.1:5701, and this lease holds 127\.0\.0\.1:5700/,
    );
    for (const refused of [
      ["emu", "kill"],
      ["-s", SERIAL, "emu", "avd", "path"],
      ["emu", "help"],
    ]) {
      await expect(adbFor(refused)).rejects.toThrow(/Refusing `simlock adb emu`/);
    }

    const serverPath = "/simlock/vendor/scrcpy-server-v5.0.1";
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock/vendor");
    await filesystem.writeFileAtomic(serverPath, "jar");
    const pushed = (): ScriptedProcessExpectation => ({
      match: { command: "/sdk/adb", args: ["-s", SERIAL, "push", serverPath, /simlock-scrcpy-/] },
      result: { code: 1, stderr: "error: closed", stdout: "" },
    });
    const removed = (): ScriptedProcessExpectation => ({
      match: { command: "/sdk/adb", args: ["-s", SERIAL, "shell", "rm", "-f", /simlock-scrcpy-/] },
    });
    const settings = { bitrateKbps: 1500, fps: 30, maxDimension: 720 };
    const signal = new AbortController().signal;
    const size: ScriptedProcessExpectation = {
      match: {
        command: "/sdk/adb",
        args: ["-s", SERIAL, "shell", "dumpsys", "window", "displays"],
      },
      stdoutLines: ["    cur=1080x2400 app=1080x2300 rng=1080x1000-2300x2300"],
    };
    const cases = [
      {
        open: async (backend: RedroidBackend) =>
          await backend.screenCapture?.open(leased, settings, signal),
        script: [pushed(), removed()],
      },
      {
        open: async (backend: RedroidBackend) => await backend.input?.open(leased, signal),
        script: [size, pushed(), removed()],
      },
    ];
    for (const { open, script } of cases) {
      const runner = new ScriptedProcessRunner(script);
      const backend = backendOver(runner, new FakeTcpProbe(), {
        filesystem,
        scrcpyServerPath: serverPath,
        tcpStreamConnector: new FakeTcpStreamConnector(),
      });

      expect([backend.screenCapture, backend.input]).not.toContain(undefined);
      await expect(open(backend)).rejects.toThrow(/error: closed/);
      expect(
        new Set(runner.calls.map((call) => call.options.env?.ANDROID_ADB_SERVER_PORT)),
      ).toEqual(new Set(["5038"]));
    }

    const reversing = new ScriptedProcessRunner([
      {
        match: {
          command: "/sdk/adb",
          args: ["-s", SERIAL, "reverse", "--no-rebind", "tcp:8080", /^tcp:\d+$/],
        },
      },
      { match: { command: "/sdk/adb", args: ["disconnect", SERIAL] } },
      { match: { command: "docker", args: ["stop", "-t", "2", CONTAINER] } },
      { match: { command: "docker", args: ["rm", "-f", CONTAINER] } },
    ]);
    const listeners = new FakeTcpListenerFactory();
    const tunnelBackend = backendOver(reversing, new FakeTcpProbe(), {
      tcpListener: listeners,
      tcpStreamConnector: new FakeTcpStreamConnector(),
    });
    const tunnels = tunnelBackend.deviceTcp;
    if (tunnels?.supportsEmulatorPort === undefined)
      throw new Error("the backend offers no tunnels");

    expect(tunnels.supports(leased)).toBe(true);
    expect(tunnels.supportsEmulatorPort(leased)).toBe(false);
    await expect(tunnels.reverse(leased, 8080, signal)).resolves.toMatchObject({
      hostPort: expect.any(Number),
    });
    expect(reversing.calls[0]?.options.env?.ANDROID_ADB_SERVER_PORT).toBe("5038");

    // why: the container's end frees the tunnel port it held, so a later lease on the worker can take it.
    expect(listeners.listeners.map((listener) => listener.closed)).toEqual([false]);
    await tunnelBackend.destroy(leased);
    expect(listeners.listeners.map((listener) => listener.closed)).toEqual([true]);

    // why: an engine that restarts builds a new backend, and the lease that ends after it still frees the port its first backend's tunnel held.
    const tunnelsHeld = {};
    const again = new ScriptedProcessRunner([
      {
        match: {
          command: "/sdk/adb",
          args: ["-s", SERIAL, "reverse", "--no-rebind", "tcp:8080", /^tcp:\d+$/],
        },
      },
      { match: { command: "/sdk/adb", args: ["disconnect", SERIAL] } },
      { match: { command: "docker", args: ["stop", "-t", "2", CONTAINER] } },
      { match: { command: "docker", args: ["rm", "-f", CONTAINER] } },
    ]);
    const restartedListeners = new FakeTcpListenerFactory();
    const startAgain = () =>
      backendOver(again, new FakeTcpProbe(), {
        tcpListener: restartedListeners,
        tcpStreamConnector: new FakeTcpStreamConnector(),
        tunnels: tunnelsHeld,
      });
    await startAgain().deviceTcp?.reverse(leased, 8080, signal);
    expect(restartedListeners.listeners.map((listener) => listener.closed)).toEqual([false]);

    await startAgain().destroy(leased);

    expect(restartedListeners.listeners.map((listener) => listener.closed)).toEqual([true]);
  });

  it("holds the ports a leased device's rules point to when the start sweep could not list them, as it does for an emulator (#2360)", async () => {
    const signal = new AbortController().signal;
    const otherSerial = "127.0.0.1:5701";
    const other = {
      ...leased,
      address: otherSerial,
      deviceId: "dev2",
      driverData: { ...leased.driverData, port: 5701, serial: otherSerial },
    } as const satisfies VirtualDriverDevice;
    const listing = (serial: string, result: ProcessResult | undefined) =>
      ({
        match: { command: "/sdk/adb", args: ["-s", serial, "reverse", "--list"] },
        ...(result === undefined ? {} : { result }),
      }) satisfies ScriptedProcessExpectation;
    const runner = new ScriptedProcessRunner([
      listing(SERIAL, { code: 1, stderr: "error: device offline", stdout: "" }),
      listing(SERIAL, { code: 0, stderr: "", stdout: "host-19 tcp:5173 tcp:47000\n" }),
      {
        match: {
          command: "/sdk/adb",
          args: ["-s", otherSerial, "reverse", "--no-rebind", "tcp:5173", "tcp:47001"],
        },
      },
    ]);
    const backend = backendOver(runner, new FakeTcpProbe(), {
      tcpListener: new FakeTcpListenerFactory(),
      tcpStreamConnector: new FakeTcpStreamConnector(),
    });

    await backend.deviceTcp?.sweep([{ device: leased, leased: true }]);
    const reversed = await backend.deviceTcp?.reverse(other, 5173, signal);

    expect(reversed?.hostPort).toBe(47_001);
  });
});

describe("the Redroid module's prerequisite check reads its settings from the android section whole", () => {
  it("aims the engine call at the context under `redroid` in the section, and at the default engine when the section names it elsewhere", async () => {
    const INFO = ["info", "--format", "{{.OSType}} {{.Architecture}}"];
    const down = { code: 1, stderr: "Cannot connect to the Docker daemon", stdout: "" };
    const asked = async (section: Readonly<Record<string, unknown>>, args: readonly string[]) => {
      const runner = new ScriptedProcessRunner([
        { match: { args, command: "docker" }, result: down },
      ]);
      await redroidModule.prerequisites!.check({
        env: {},
        filesystem: new MemoryFilesystem(),
        homeDirectory: "/home/simlock",
        hostPlatform: "linux",
        processRunner: runner,
        section,
      });
      return runner.calls.map((call) => [call.command, ...call.args]);
    };

    expect(
      (await asked({ redroid: { context: "colima" } }, ["--context", "colima", ...INFO]))[0],
    ).toEqual([
      "docker",
      "--context",
      "colima",
      "info",
      "--format",
      "{{.OSType}} {{.Architecture}}",
    ]);
    expect((await asked({ context: "colima" }, INFO))[0]).toEqual([
      "docker",
      "info",
      "--format",
      "{{.OSType}} {{.Architecture}}",
    ]);
  });
});
