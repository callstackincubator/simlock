import { describe, expect, it } from "vitest";

import {
  BackendNotRunningError,
  BackendRejectedError,
  type BackendRejection,
  ComponentNotOwnedError,
  type VirtualDriverDevice,
  type VirtualSpec,
} from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { FakeTcpProbe } from "../../ports/tcp/index.js";
import { advanceUntil } from "../../test-support/advance-until.js";
import { BackendSupervisor, createAndroidPlatformDriver } from "./index.js";
import { createRedroidBackend, startRedroidBackend } from "./redroid/index.js";

const INFO_MATCH = {
  command: "docker",
  args: ["info", "--format", "{{.OSType}} {{.Architecture}}"],
};
const LIST_MATCH = {
  command: "docker",
  args: [
    "ps",
    "-a",
    "--filter",
    "label=simlock.instance=0123456789abcdef",
    "--filter",
    "label=simlock.backend=redroid",
    "--format",
    '{{.Names}} {{.State}} {{.Label "simlock.device"}} {{.Label "simlock.port"}}',
  ],
};
const down = (match: typeof INFO_MATCH | typeof LIST_MATCH): ScriptedProcessExpectation => ({
  match,
  result: {
    code: 1,
    stderr: "failed to connect to the docker API at unix:///c.sock\n",
    stdout: "",
  },
});
const linux: ScriptedProcessExpectation = { match: INFO_MATCH, stdoutLines: ["linux aarch64"] };
const leased: VirtualDriverDevice = {
  address: "127.0.0.1:5700",
  backend: "redroid",
  deviceId: "dev1",
  driverData: {
    container: "simlock-01234567-dev1",
    image: "redroid/redroid:14.0.0_64only-240527",
    imageId: "sha256:aa",
    port: 5700,
    serial: "127.0.0.1:5700",
  },
  physical: false,
};
const redroidSpec: VirtualSpec = {
  backend: "redroid",
  model: "Pixel 8",
  osVersion: "34",
  physical: false,
  platform: "android",
};
const STOP_FAILED = {
  match: { command: "docker", args: ["stop", "-t", "2", "simlock-01234567-dev1"] },
  result: {
    code: 1,
    stderr:
      "Cannot connect to the Docker daemon at unix:///c.sock. Is the docker daemon running?\n",
    stdout: "",
  },
};
const START_FAILED = {
  match: { command: "docker", args: ["start", "simlock-01234567-dev1"] },
  result: {
    code: 1,
    stderr:
      "failed to connect to the docker API at tcp://10.0.0.5:2375; check if the path is correct and if the daemon is running: dial tcp 10.0.0.5:2375: connect: connection refused\n",
    stdout: "",
  },
};
const DISCONNECT = {
  match: { command: "/sdk/adb", args: ["disconnect", "127.0.0.1:5700"] },
};
const UNSERVABLE = [DISCONNECT, STOP_FAILED, linux, DISCONNECT, START_FAILED];
/** why: an expectation as the call it answers, `command arg…`; only a call of plain strings is listed. */
const callOf = (expectation: ScriptedProcessExpectation): string => {
  const { command, args } = expectation.match;
  if (typeof command !== "string" || !args.every((arg) => typeof arg === "string")) return "";
  return [command, ...args].join(" ");
};
/** why: the calls of the row, as `command arg…`, which is what its row lists them by. */
const AD = "/sdk/adb disconnect 127.0.0.1:5700";
const STOP = "docker stop -t 2 simlock-01234567-dev1";
const INFO = `docker ${INFO_MATCH.args.join(" ")}`;
const PS = `docker ${LIST_MATCH.args.join(" ")}`;

const SAVE_REFUSAL =
  "A redroid device cannot be saved as a baseline; lease an emulator (--requires avd) to save one";

/** why: one rig per case; `script` holds every call the runner answers, beginning with the `docker info` of the first start, so a row lists what the case does after that start and what the check after it does. */
function rig(script: readonly ScriptedProcessExpectation[]) {
  const runner = new ScriptedProcessRunner([linux, ...script]);
  const clock = new FakeClock();
  const rejected: BackendRejection["payload"][] = [];
  const supervisor = new BackendSupervisor({
    clock,
    onRejected: (payload) => rejected.push(payload),
    starters: [
      {
        id: "redroid",
        imageTags: false,
        saveRefusal: SAVE_REFUSAL,
        start: async () =>
          await startRedroidBackend({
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
          }),
      },
    ],
  });
  const driver = createAndroidPlatformDriver({
    backends: [],
    phones: new FakeDriver({ availableOsVersions: ["14"], clock, platform: "android" }),
    supervisor,
  });
  const running = (): readonly string[] => {
    if (driver.backends === undefined) throw new Error("the platform driver lists no backends");
    return driver.backends();
  };
  /** why: the clock steps in 30 s ticks, the interval of the supervisor's checks, until `until` holds. */
  const tick = async (until: () => boolean) =>
    await advanceUntil(clock, until, { stepMs: 30_000, withinMs: 30_000 });
  const made = () => runner.calls.map((call) => [call.command, ...call.args].join(" "));
  return { driver, made, rejected, running, supervisor, tick };
}

describe("a running Redroid backend whose engine stops", () => {
  it.each([
    {
      // why: the check runs `docker info` on the running backend; its refusal is the call that finds the engine down, and the next check tries it again.
      case: "the 30 s check's docker info fails",
      found: "check" as const,
      foundCalls: [INFO],
      script: [down(INFO_MATCH), down(INFO_MATCH)],
    },
    {
      // why: a listing is not a check; it runs `docker ps` itself, before any tick, and the next check starts the backend again.
      case: "a listing's docker ps fails",
      found: "listing" as const,
      foundCalls: [PS],
      script: [down(LIST_MATCH), linux],
      verb: async (x: ReturnType<typeof rig>) => await x.driver.listManaged(),
    },
    {
      // why: `shutdown` disconnects adb and stops the container; the engine's refusal of the stop is the call that finds it down, and the next check starts the backend again.
      case: "shutdown finds the engine down",
      found: "verb" as const,
      foundCalls: [AD, STOP],
      script: [DISCONNECT, STOP_FAILED, linux],
      verb: async (x: ReturnType<typeof rig>) => await x.driver.shutdown(leased),
    },
  ])(
    "$case takes the backend out of service, leaves it not running, and says engine-unreachable once",
    async (row) => {
      const x = rig(row.script);
      await x.supervisor.start();
      expect(x.running()).toEqual(["redroid"]);

      if (row.found === "check") {
        await x.tick(() => x.made().length >= 2);
      } else if (row.found === "listing") {
        expect(await x.driver.listManaged()).toEqual({
          devices: [],
          processes: [],
          unreadableBackends: ["redroid"],
        });
      } else {
        await x.tick(() => x.made().length >= 1);
        expect(x.running()).toEqual(["redroid"]);
        await expect(row.verb(x)).rejects.toBeInstanceOf(BackendNotRunningError);
      }
      expect(x.running()).toEqual([]);
      expect(x.rejected.map((payload) => payload.reason)).toEqual(["engine-unreachable"]);
      await expect(x.driver.provision(redroidSpec)).rejects.toBeInstanceOf(BackendNotRunningError);
      expect(x.rejected).toHaveLength(1);

      const calls = 1 + row.script.length;
      await x.tick(() => x.made().length >= calls);
      expect(x.made(), "the calls the engine saw").toEqual([
        INFO,
        ...row.foundCalls,
        ...row.script.slice(row.foundCalls.length).map(callOf),
      ]);
      expect(x.rejected).toHaveLength(1);
      x.supervisor.stop();
    },
  );
});

describe("a lease that ends at a Redroid whose engine stopped stays reclaiming and still refuses a save", () => {
  it("is refused at destroy with the backend down and says engine-unreachable once, and refuses save before and after", async () => {
    // why: a lease that ends between two checks finds the engine down: the device stays `reclaiming` (`BackendNotRunningError`, never a plain failure that quarantines it), the backend is down at once, and `baseline save` is refused with the same words as while it runs.
    const x = rig(UNSERVABLE);
    // why: `saveRefusal` is an optional method, so `x.driver.saveRefusal?.(leased)` would pass when the driver drops it; this calls it where a missing one fails.
    const refusedSave = (): string | undefined => {
      const save = x.driver.saveRefusal;
      if (save === undefined) throw new Error("the platform driver refuses no save");
      return save.call(x.driver, leased);
    };
    await x.supervisor.start();
    expect(x.running()).toEqual(["redroid"]);
    expect(refusedSave()).toBe(SAVE_REFUSAL);

    await x.tick(() => x.made().length >= 1);
    await expect(x.driver.destroy(leased)).rejects.toBeInstanceOf(BackendNotRunningError);

    expect(x.running()).toEqual([]);
    expect(x.rejected.map((payload) => payload.reason)).toEqual(["engine-unreachable"]);
    expect(x.made()).toEqual([INFO, AD, STOP]);
    expect(refusedSave()).toBe(SAVE_REFUSAL);
    x.supervisor.stop();
  });
});

describe("the platform driver's dispose stops the engine checks of its backends", () => {
  it("starts no backend again at a 30 s tick after dispose, though one ran before it", async () => {
    const clock = new FakeClock();
    let starts = 0;
    const supervisor = new BackendSupervisor({
      clock,
      starters: [
        {
          id: "redroid",
          imageTags: false,
          start: async () => {
            starts += 1;
            throw new BackendRejectedError("engine-unreachable", "down");
          },
        },
      ],
    });
    const driver = createAndroidPlatformDriver({
      backends: [],
      phones: new FakeDriver({ availableOsVersions: ["14"], clock, platform: "android" }),
      supervisor,
    });
    await supervisor.start();
    await advanceUntil(clock, () => starts >= 2, { stepMs: 30_000, withinMs: 30_000 });
    expect(starts).toBe(2);

    await driver.dispose?.();
    clock.advance(120_000);
    await Promise.resolve();

    expect(starts).toBe(2);
  });
});

describe("an operator installs, lists and removes redroid-34 through the platform driver, and every other id is unknown", () => {
  const TAGS = [
    ["31", "12.0.0_64only-240527"],
    ["33", "13.0.0_64only-240527"],
    ["34", "14.0.0_64only-240527"],
    ["35", "15.0.0_64only-250627"],
  ] as const;
  const IMAGE_34 = "redroid/redroid:14.0.0_64only-240527";
  const INSPECT_FORMAT = "{{.Id}} {{.Size}}";
  const NO_SUCH_IMAGE = {
    code: 1,
    stderr: "Error response from daemon: No such image: redroid/redroid:x\n",
    stdout: "",
  };
  /** why: I12: the engine's answer to `docker image inspect` for each API level in turn; a level with no entry is an image the engine does not hold. */
  const inspections = (held: Readonly<Record<string, string>>): ScriptedProcessExpectation[] =>
    TAGS.map(([level, tag]) => {
      const match = {
        command: "docker",
        args: ["image", "inspect", `redroid/redroid:${tag}`, "--format", INSPECT_FORMAT],
      };
      const answer = held[level];
      return answer === undefined
        ? { match, result: NO_SUCH_IMAGE }
        : { match, stdoutLines: [answer] };
    });
  const inspectOf = (answer: string | undefined): ScriptedProcessExpectation => ({
    match: {
      command: "docker",
      args: ["image", "inspect", IMAGE_34, "--format", INSPECT_FORMAT],
    },
    ...(answer === undefined ? { result: NO_SUCH_IMAGE } : { stdoutLines: [answer] }),
  });
  const SIZE = 674_553_971;
  const HELD = `sha256:0a61 ${String(SIZE)}`;
  const serves = { backend: "redroid", osVersion: "34" };

  function redroidOver(runner: ScriptedProcessRunner, clock: FakeClock) {
    return createRedroidBackend({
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
  }
  function driverOver(
    runner: ScriptedProcessRunner,
    redroidRuns = true,
    phoneVersions: readonly string[] = [],
  ) {
    const clock = new FakeClock();
    return createAndroidPlatformDriver({
      backends: redroidRuns ? [{ backend: redroidOver(runner, clock), id: "redroid" }] : [],
      phones: new FakeDriver({ availableOsVersions: phoneVersions, clock, platform: "android" }),
    });
  }
  const unknown =
    "Unknown component redroid-99; known: redroid-31, redroid-33, redroid-34, redroid-35";
  const options = () => ({ onProgress: () => undefined, signal: new AbortController().signal });

  it("installs by pulling the image and reading its id, finds an installed one without a pull, lists redroid-34 with its size, removes only the image whose id was recorded, fails a listing the engine stops during and lists the SDK components alone after it, reads a failed inspect as no answer of the image's, leaves an SDK component to the phone part and refuses to remove an image the engine will not, and refuses redroid-99 and a worker that does not run Redroid as unknown", async () => {
    const runner = new ScriptedProcessRunner([
      inspectOf(undefined),
      inspectOf(undefined),
      {
        match: { command: "docker", args: ["pull", IMAGE_34] },
        stdoutLines: ["Status: Downloaded"],
      },
      inspectOf(HELD),
      inspectOf(HELD),
      ...inspections({ "34": HELD }),
      ...inspections({ "34": HELD }),
      { match: { command: "docker", args: ["image", "rm", IMAGE_34] } },
      ...inspections({}),
      ...inspections({ "34": "sha256:ffff 1" }),
    ]);
    const driver = driverOver(runner);
    const receipt = { imageId: "sha256:0a61" };

    await expect(driver.findComponent("redroid-34")).resolves.toBeUndefined();
    await expect(driver.installComponent("redroid-34", options())).resolves.toEqual({
      outcome: "installed",
      receipt,
      serves,
      version: "redroid-34",
    });
    await expect(driver.findComponent("redroid-34")).resolves.toEqual({
      receipt,
      serves,
      version: "redroid-34",
    });
    expect(driver.componentFootprint("redroid-34")).toBeUndefined();
    await expect(driver.listComponents()).resolves.toEqual([
      { foreignDevices: 0, receipt, serves, sizeBytes: SIZE, version: "redroid-34" },
    ]);
    await expect(driver.removeComponent(receipt, options())).resolves.toEqual({ sizeBytes: SIZE });
    await expect(driver.removeComponent({ imageId: "sha256:other" }, options())).rejects.toThrow(
      ComponentNotOwnedError,
    );
    expect(
      runner.calls.filter((call) => call.args[0] === "image" && call.args[1] === "rm"),
    ).toHaveLength(1);

    const stopped = driverOver(new ScriptedProcessRunner([]), false);
    await expect(driver.findComponent("redroid-99")).rejects.toThrow(unknown);
    await expect(driver.installComponent("redroid-99", options())).rejects.toThrow(unknown);
    await expect(stopped.installComponent("redroid-34", options())).rejects.toThrow(
      unknown.replace("redroid-99", "redroid-34"),
    );
    await expect(stopped.findComponent("redroid-constructor")).rejects.toThrow(
      unknown.replace("redroid-99", "redroid-constructor"),
    );
    await expect(driver.installComponent("redroid-constructor", options())).rejects.toThrow(
      unknown.replace("redroid-99", "redroid-constructor"),
    );
    await expect(stopped.listComponents()).resolves.toEqual([]);

    const said: BackendRejection["payload"][] = [];
    const dyingClock = new FakeClock();
    const dyingBackend = redroidOver(
      new ScriptedProcessRunner([
        {
          match: {
            command: "docker",
            args: ["image", "inspect", `redroid/redroid:${TAGS[0][1]}`, "--format", INSPECT_FORMAT],
          },
          result: {
            code: 1,
            stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
            stdout: "",
          },
        },
      ]),
      dyingClock,
    );
    const supervisor = new BackendSupervisor({
      clock: dyingClock,
      onRejected: (payload) => said.push(payload),
      starters: [{ id: "redroid", imageTags: false, start: async () => dyingBackend }],
    });
    await supervisor.start();
    const dying = createAndroidPlatformDriver({
      backends: [],
      phones: new FakeDriver({
        availableOsVersions: ["33"],
        clock: dyingClock,
        platform: "android",
      }),
      supervisor,
    });
    await expect(dying.listComponents()).rejects.toThrow(BackendRejectedError);
    expect(said).toEqual([
      expect.objectContaining({ backend: "redroid", reason: "engine-unreachable" }),
    ]);
    // why: unreadable is not gone: once the engine is down a removal's listing rejects at every call, a display listing keeps the SDK images, and an SDK image stays removable.
    await expect(dying.listComponents()).rejects.toThrow(BackendNotRunningError);
    await expect(dying.listComponents({ component: "redroid-34" })).rejects.toThrow(
      BackendNotRunningError,
    );
    await expect(dying.listComponents({ component: "redroid-34" })).rejects.toThrow(
      BackendNotRunningError,
    );
    await expect(dying.listComponents({ partial: true })).resolves.toEqual([
      expect.objectContaining({ version: "33" }),
    ]);
    await expect(dying.listComponents({ component: "33" })).resolves.toEqual([
      expect.objectContaining({ version: "33" }),
    ]);
    supervisor.stop();

    const warned: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const logger: Logger = {
      debug: () => undefined,
      error: () => undefined,
      info: () => undefined,
      warn: (message, fields) => warned.push({ fields, message }),
      child: () => logger,
    };
    const unlistable = createAndroidPlatformDriver({
      backends: [
        {
          backend: redroidOver(
            new ScriptedProcessRunner([
              {
                match: {
                  command: "docker",
                  args: [
                    "image",
                    "inspect",
                    `redroid/redroid:${TAGS[0][1]}`,
                    "--format",
                    INSPECT_FORMAT,
                  ],
                },
                result: { code: 1, stderr: "permission denied\n", stdout: "" },
              },
            ]),
            new FakeClock(),
          ),
          id: "redroid",
        },
      ],
      logger,
      phones: new FakeDriver({
        availableOsVersions: ["33"],
        clock: new FakeClock(),
        platform: "android",
      }),
    });
    await expect(unlistable.listComponents({ partial: true })).resolves.toEqual([
      expect.objectContaining({ version: "33" }),
    ]);
    expect(warned).toEqual([
      {
        fields: expect.objectContaining({ platform: "android" }) as unknown,
        message: "A driver could not list its installed components",
      },
    ]);

    const neverAnswered = createAndroidPlatformDriver({
      backends: [],
      notRunning: ["redroid"],
      phones: new FakeDriver({
        availableOsVersions: ["33"],
        clock: new FakeClock(),
        platform: "android",
      }),
    });
    await expect(neverAnswered.listComponents({ component: "redroid-34" })).rejects.toThrow(
      BackendNotRunningError,
    );
    await expect(neverAnswered.listComponents()).rejects.toThrow(BackendNotRunningError);

    const unreadable = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["image", "inspect", IMAGE_34, "--format", INSPECT_FORMAT],
        },
        result: { code: 1, stderr: "permission denied\n", stdout: "" },
      },
    ]);
    await expect(driverOver(unreadable).installComponent("redroid-34", options())).rejects.toThrow(
      `docker image inspect ${IMAGE_34} failed: permission denied`,
    );
    expect(unreadable.calls.map((call) => call.args[0])).toEqual(["image"]);

    const sdk = driverOver(new ScriptedProcessRunner([]), true, ["33"]);
    expect(sdk.componentFootprint("33")).toMatchObject({ bytes: 0 });
    await expect(sdk.removeComponent({ preinstalled: "33" }, options())).resolves.toEqual({});
    await expect(stopped.removeComponent(receipt, options())).rejects.toThrow(
      BackendNotRunningError,
    );

    const refused = driverOver(
      new ScriptedProcessRunner([
        ...inspections({ "34": HELD }),
        {
          match: { command: "docker", args: ["image", "rm", IMAGE_34] },
          result: {
            code: 1,
            stderr:
              "Error response from daemon: conflict: unable to delete 0a1b2c3d4e5f (must be forced) - image is being used by stopped container 4f1c2a9b8d77\n",
            stdout: "",
          },
        },
      ]),
    );
    await expect(refused.removeComponent(receipt, options())).rejects.toThrow(
      `docker image rm ${IMAGE_34} failed: Error response from daemon: conflict: unable to delete`,
    );
  });
});
