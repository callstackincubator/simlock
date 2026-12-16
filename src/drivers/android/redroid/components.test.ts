import { describe, expect, it, vi } from "vitest";

import { EventBus } from "../../../bus/index.js";
import { ComponentInstaller, DriverCatalog } from "../../../core/index.js";
import {
  ComponentInstallerClosedError,
  ComponentInstallTimeoutError,
} from "../../../core/errors/index.js";
import { SerializedDecision } from "../../../core/domain/index.js";
import {
  BackendNotRunningError,
  BackendRejectedError,
  BadDeviceRequestError,
  ComponentNotOwnedError,
  DriverCrashError,
  DiskSpaceGuard,
  type ComponentInstallProgress,
} from "../../../driver-api/index.js";
import { FakeDriver } from "../../../driver-api/testing.js";
import { ProcessSpawnError } from "../../../ports/process/index.js";
import { MemoryFilesystem } from "../../../ports/filesystem/index.js";
import { FakeClock } from "../../../ports/clock/index.js";
import { BackendSupervisor, createAndroidPlatformDriver } from "../index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../ports/process/testing.js";
import { FakeTcpProbe } from "../../../ports/tcp/index.js";
import { promiseState, type PromiseState } from "../../../test-support/promise-state.js";
import { createRedroidBackend } from "./index.js";

const IMAGE = "redroid/redroid:14.0.0_64only-240527";
const TAGS = [
  "12.0.0_64only-240527",
  "13.0.0_64only-240527",
  "14.0.0_64only-240527",
  "15.0.0_64only-250627",
];
const COLIMA = ["--context", "colima"];
const ABSENT = { code: 1, stderr: "Error response from daemon: No such image: x\n", stdout: "" };
const inspect = (
  tag: string,
  held: boolean,
  aim: readonly string[] = [],
): ScriptedProcessExpectation => ({
  match: {
    command: "docker",
    args: [...aim, "image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
  },
  ...(held ? { stdoutLines: ["sha256:0a61 674553971"] } : { result: ABSENT }),
});
const pull = (
  extra: Partial<ScriptedProcessExpectation>,
  args: readonly string[] = ["pull", IMAGE],
): ScriptedProcessExpectation => ({ match: { command: "docker", args }, ...extra });

/** why: a worker whose `docker` is gone from the PATH after some calls: the runner cannot start the child at call number `at` (counting from 0). */
class DockerGoneAt extends ScriptedProcessRunner {
  #seen = 0;

  constructor(
    expectations: readonly ScriptedProcessExpectation[],
    readonly at: number,
  ) {
    super(expectations);
  }

  override async run(...args: Parameters<ScriptedProcessRunner["run"]>) {
    if (this.#seen++ === this.at) throw new ProcessSpawnError(args[0], args[1]);
    return super.run(...args);
  }
}

function backendOver(
  runner: ScriptedProcessRunner,
  docker: { context?: string; host?: string } = {},
) {
  const components = createRedroidBackend({
    adb: "/sdk/adb",
    adbServerPort: 5038,
    baseEnv: {},
    bootTimeoutMs: 60_000,
    clock: new FakeClock(),
    docker,
    idGenerator: { generate: () => "dev1" },
    instanceId: "0123456789abcdef",
    processRunner: runner,
    tcpProbe: new FakeTcpProbe(),
  });
  return components;
}

describe("a Redroid lease whose image is missing names redroid-<API level> to pull, and the pull reports a layer at a time and fails with the engine's words", () => {
  it("names the component for a level it knows and none for one it does not", async () => {
    const missing = () => TAGS.map((tag) => inspect(tag, false));
    const request = { model: "Pixel 8", platform: "android" } as const;
    const known = await backendOver(new ScriptedProcessRunner(missing()))
      .resolveSpec({ ...request, osVersion: "34" })
      .catch((error: unknown) => error);
    expect(known).toMatchObject({ component: "redroid-34", downloadable: true });
    const unknown = await backendOver(new ScriptedProcessRunner(missing()))
      .resolveSpec({ ...request, osVersion: "99" })
      .catch((error: unknown) => error);
    expect(unknown).toMatchObject({ component: undefined, downloadable: false });
  });

  /** why: the driver the operator's worker runs: the Redroid backend under the platform driver, the seam an install request reaches. */
  function driverOver(
    runner: ScriptedProcessRunner,
    docker: { context?: string; host?: string } = {},
  ) {
    return createAndroidPlatformDriver({
      backends: [{ backend: backendOver(runner, docker), id: "redroid" }],
      phones: new FakeDriver({
        availableOsVersions: [],
        clock: new FakeClock(),
        platform: "android",
      }),
    });
  }

  it("maps a pull's layer lines to the percentage of layers pulled the requester sees", async () => {
    const progress: ComponentInstallProgress[] = [];
    const runner = new ScriptedProcessRunner([
      inspect(TAGS[2]!, false, COLIMA),
      pull(
        {
          stdoutLines: [
            "14.0.0_64only-240527: Pulling from redroid/redroid",
            "a1: Pulling fs layer",
            "b2: Pulling fs layer",
            "c3: Pulling fs layer",
            "a1: Pull complete",
            "c3: Already exists",
            "b2: Pull complete",
            `Status: Downloaded newer image for ${IMAGE}`,
          ],
        },
        [...COLIMA, "pull", IMAGE],
      ),
      inspect(TAGS[2]!, true, COLIMA),
    ]);
    const installed = await driverOver(runner, { context: "colima" }).installComponent(
      "redroid-34",
      {
        onProgress: (next) => progress.push(next),
        signal: new AbortController().signal,
      },
    );
    expect(installed.outcome).toBe("installed");
    expect(progress).toEqual([
      { percent: 33, stage: "downloading" },
      { percent: 66, stage: "downloading" },
      { percent: 100, stage: "downloading" },
    ]);
  });

  it.each([
    {
      name: "ends a pull its signal stops with a message naming the pull",
      docker: {},
      script: [inspect(TAGS[2]!, false), pull({ hangs: true })],
      abort: "ended" as const,
      error: `docker pull ${IMAGE} was ended before it finished`,
    },
    {
      name: "fails with the engine's message for a tag that is not upstream",
      docker: {},
      script: [
        inspect(TAGS[2]!, false),
        pull({
          result: {
            code: 1,
            stderr:
              'Error response from daemon: failed to resolve reference "docker.io/redroid/redroid:14.0.0_64only-240527": docker.io/redroid/redroid:14.0.0_64only-240527: not found\n',
            stdout: "",
          },
        }),
      ],
      error: `docker pull ${IMAGE} failed: Error response from daemon: failed to resolve reference "docker.io/redroid/redroid:14.0.0_64only-240527": docker.io/redroid/redroid:14.0.0_64only-240527: not found`,
    },
  ] as {
    name: string;
    docker: { context?: string; host?: string };
    script: ScriptedProcessExpectation[];
    abort?: "ended";
    error: string;
  }[])(
    "pulls a missing image through the driver, $name",
    async ({ abort, docker, error, script }) => {
      const runner = new ScriptedProcessRunner([...script]);
      const stopping = new AbortController();
      const installing = driverOver(runner, docker).installComponent("redroid-34", {
        onProgress: () => undefined,
        signal: abort === "ended" ? stopping.signal : new AbortController().signal,
      });
      const settled = installing.catch((caught: unknown) => caught);
      if (abort === "ended") {
        // why: the abort counts only once the pull has started; wait for that call, not for a count of turns.
        await vi.waitFor(() =>
          expect(runner.calls.some((call) => call.args[0] === "pull")).toBe(true),
        );
        stopping.abort();
      }
      expect(await settled).toMatchObject({ message: error });
    },
  );

  it("aims the pull at the operator's context and host, and pulls nothing for an image the engine holds", async () => {
    const hosted = new ScriptedProcessRunner([
      inspect(TAGS[2]!, false, COLIMA),
      pull({ stdoutLines: ["Status: Downloaded"] }, [...COLIMA, "pull", IMAGE]),
      inspect(TAGS[2]!, true, COLIMA),
    ]);
    await expect(
      driverOver(hosted, { context: "colima", host: "tcp://engine:2375" }).installComponent(
        "redroid-34",
        { onProgress: () => undefined, signal: new AbortController().signal },
      ),
    ).resolves.toMatchObject({ outcome: "installed" });
    expect(hosted.calls.map(({ args }) => args.join(" "))).toEqual([
      `--context colima image inspect redroid/redroid:${TAGS[2]} --format {{.Id}} {{.Size}}`,
      `--context colima pull ${IMAGE}`,
      `--context colima image inspect redroid/redroid:${TAGS[2]} --format {{.Id}} {{.Size}}`,
    ]);
    expect(hosted.calls[1]?.options.env).toMatchObject({
      DOCKER_HOST: "tcp://engine:2375",
    });

    const present = new ScriptedProcessRunner([inspect(TAGS[2]!, true)]);
    await expect(
      driverOver(present).installComponent("redroid-34", {
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: "already-installed" });
    expect(present.calls.some((call) => call.args[0] === "pull")).toBe(false);
  });

  describe("through the component installer", () => {
    const timeoutMs = 60_000;
    async function settle(): Promise<void> {
      for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    }
    function installerOver(runner: ScriptedProcessRunner) {
      const clock = new FakeClock(1_000);
      const bus = new EventBus(clock);
      const installed: unknown[] = [];
      bus.subscribe("component.installed", (envelope) => installed.push(envelope.payload));
      const recorded: unknown[] = [];
      const driver = createAndroidPlatformDriver({
        backends: [{ backend: backendOver(runner), id: "redroid" }],
        phones: new FakeDriver({ availableOsVersions: [], clock, platform: "android" }),
      });
      const installer = new ComponentInstaller({
        clock,
        decisions: new SerializedDecision(),
        diskSpace: new DiskSpaceGuard(),
        drivers: new DriverCatalog([driver]),
        eventBus: bus,
        filesystem: new MemoryFilesystem(),
        registry: {
          deleteComponent: () => Promise.resolve(),
          recordComponent: (record: unknown) => {
            recorded.push(record);
            return Promise.resolve();
          },
          snapshot: { components: [], devices: [], leases: [], virtualDevices: [] },
        },
        timeoutMs,
      });
      return { clock, installed, installer, recorded };
    }
    const request = { component: "redroid-34", platform: "android" } as const;

    type Engine =
      | "running"
      | "unreadable"
      | "down"
      | "never-answered"
      | "not-listed"
      | "drained-running"
      | "drained-down";
    const DOCKER_DOWN = {
      code: 1,
      stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
      stdout: "",
    };
    const inspectAll = (held: Readonly<Record<number, string>>): ScriptedProcessExpectation[] =>
      TAGS.map((tag, index) => ({
        match: {
          command: "docker",
          args: ["image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
        },
        ...(held[index] === undefined ? { result: ABSENT } : { stdoutLines: [held[index]] }),
      }));
    const REMOVE_IMAGE: ScriptedProcessExpectation = {
      match: { command: "docker", args: ["image", "rm", IMAGE] },
    };
    const HELD = inspectAll({ 2: "sha256:0a61 674553971" });
    const REMOVE_ARGS = { command: "docker", args: ["image", "rm", IMAGE] };
    const TIMED_OUT = {
      code: null,
      endedBy: "timeout",
      signal: "SIGKILL",
      stderr: "",
      stdout: "",
    } as const;
    const DENIED = {
      code: 1,
      stderr:
        "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock\n",
      stdout: "",
    };
    /** why: the engine answers and refuses the delete: it is no engine that is down. Docker answers every in-use refusal as a conflict; the texts are moby v28.0.0's, the older image store's (daemon/images/image_delete.go) and the containerd store's (daemon/containerd/image_delete.go), plus a conflict wording no list of ours has. */
    const conflict = (text: string) => ({
      code: 1,
      stderr: `Error response from daemon: conflict: ${text}\n`,
      stdout: "",
    });
    const IN_USE_OLDER_STORE = conflict(
      'unable to remove repository reference "redroid/redroid:14.0.0-latest" (must force) - container 4f1c2a9b8d77 is using its referenced image 0a1b2c3d4e5f',
    );
    const IN_USE_CONTAINERD_STORE = conflict(
      "unable to delete redroid/redroid:14.0.0-latest (must be forced) - container 4f1c2a9b8d77 is using its referenced image 0a1b2c3d4e5f",
    );
    const IN_USE_RUNNING_CONTAINER = conflict(
      "unable to delete 0a1b2c3d4e5f (cannot be forced) - image is being used by running container 4f1c2a9b8d77",
    );
    const CONFLICT_NEW_WORDING = conflict("a refusal worded some other way");
    /** why: the real stderr of `docker --context nope-ctx ...` for a context that does not exist. */
    const NO_CONTEXT = {
      code: 1,
      stderr:
        'context "nope-ctx": context not found: open /home/u/.docker/contexts/meta: no such file\n',
      stdout: "",
    };
    /** why: a Docker failure no list of ours knows: the engine may be fine, so the backend keeps serving leases. */
    const UNKNOWN_FAILURE = {
      code: 1,
      stderr: "Error response from daemon: something odd happened\nsecond line\n",
      stdout: "",
    };
    const DOWN_MESSAGE = "The redroid backend of android is not running";
    /** why: a removal reads the engine twice before it deletes (the dispatch's listing, then the driver's own); a failure "at the listing" is the first call of the first, "at the delete" is the `docker image rm` after both. */
    const atListing = (result: ScriptedProcessExpectation["result"]) => [
      { match: HELD[0]!.match, result },
    ];
    const atDelete = (result: ScriptedProcessExpectation["result"]) => [
      ...HELD,
      ...HELD,
      { match: REMOVE_ARGS, result },
    ];

    /** why: the platform driver in one of the states a worker's Redroid can be in, with an SDK image 33 beside it, under a real installer whose registry holds a record of redroid-34's image id (or none). */
    async function installerWith(
      engine: Engine,
      script: readonly ScriptedProcessExpectation[],
      record = true,
      goneAt?: number,
    ) {
      const clock = new FakeClock(1_000);
      const runner =
        goneAt === undefined
          ? new ScriptedProcessRunner([...script])
          : new DockerGoneAt(script, goneAt);
      const backend = backendOver(runner);
      const starter = (drained: boolean) => ({
        drained,
        id: "redroid",
        imageTags: false,
        start: async () => {
          if (engine === "down" || engine === "drained-down") {
            throw new BackendRejectedError("engine-unreachable", "down");
          }
          return backend;
        },
      });
      const supervised = ["unreadable", "down", "drained-running", "drained-down"].includes(engine);
      const supervisor = supervised
        ? new BackendSupervisor({
            clock,
            onRejected: () => undefined,
            starters: [starter(engine.startsWith("drained"))],
          })
        : undefined;
      await supervisor?.start();
      const driver = createAndroidPlatformDriver({
        backends: engine === "running" ? [{ backend, id: "redroid" }] : [],
        ...(engine === "never-answered" ? { notRunning: ["redroid"] } : {}),
        phones: new FakeDriver({ availableOsVersions: ["33"], clock, platform: "android" }),
        ...(supervisor === undefined ? {} : { supervisor }),
      });
      const deleted: string[] = [];
      const bus = new EventBus(clock);
      const removedEvents: unknown[] = [];
      bus.subscribe("component.removed", (envelope) => removedEvents.push(envelope.payload));
      const installer = new ComponentInstaller({
        clock,
        decisions: new SerializedDecision(),
        diskSpace: new DiskSpaceGuard(),
        drivers: new DriverCatalog([driver]),
        eventBus: bus,
        filesystem: new MemoryFilesystem(),
        registry: {
          deleteComponent: (_platform: string, version: string) => {
            deleted.push(version);
            return Promise.resolve();
          },
          recordComponent: () => Promise.resolve(),
          snapshot: {
            components: record
              ? [
                  {
                    installedAt: 1_000,
                    platform: "android",
                    receipt: { imageId: "sha256:0a61" },
                    version: "redroid-34",
                  },
                ]
              : [],
            devices: [],
            leases: [],
            virtualDevices: [],
          },
        },
        timeoutMs,
      });
      return { deleted, installer, removedEvents, runner, supervisor };
    }
    const removal = (version = "redroid-34") =>
      ({ platform: "android", requesterId: "tok_admin", version }) as const;

    it("lists every SDK image and leaves out only the Redroid images while the engine cannot be read", async () => {
      const { installer, supervisor } = await installerWith("unreadable", [
        { match: inspectAll({})[0]!.match, result: DOCKER_DOWN },
      ]);
      expect((await installer.list("android")).map(({ version }) => version)).toEqual(["33"]);
      supervisor?.stop();
    });

    /** why: unreadable is not gone: "not installed" is said only where the engine answered and the image is gone; where the worker does not run Redroid the id is unknown, and where the engine cannot be read the removal rejects naming it, at every call and as an error the operator gets a code for. */
    it.each([
      {
        name: "listed, running and the recorded image held: the image is removed and its record deleted",
        engine: "running",
        script: [
          ...inspectAll({ 2: "sha256:0a61 674553971" }),
          ...inspectAll({ 2: "sha256:0a61 674553971" }),
          REMOVE_IMAGE,
          ...inspectAll({}),
        ],
        removed: true,
      },
      {
        name: "listed, running and the image gone: not installed",
        engine: "running",
        script: inspectAll({}),
        failure: ComponentNotOwnedError,
        message: "No android redroid-34 is installed now, so there is nothing to remove",
      },
      {
        name: "listed, running and another image under the tag: not the one Simlock installed",
        engine: "running",
        script: inspectAll({ 2: "sha256:ffff 1" }),
        failure: ComponentNotOwnedError,
        message: "installed now is not the one Simlock installed",
      },
      {
        name: "engine unreadable: the removal rejects naming the engine, now and at the next call",
        engine: "unreadable",
        script: [{ match: inspectAll({})[0]!.match, result: DOCKER_DOWN }],
        failure: BackendNotRunningError,
        message: "The redroid backend of android is not running",
        again: true,
      },
      {
        name: "engine down at a check: the removal rejects naming the engine",
        engine: "down",
        script: [],
        failure: BackendNotRunningError,
        message: "The redroid backend of android is not running",
      },
      {
        name: "engine that never answered: the removal rejects naming the engine",
        engine: "never-answered",
        script: [],
        failure: BackendNotRunningError,
        message: "The redroid backend of android is not running",
      },
      ...(
        [
          ["engine stopped", DOCKER_DOWN],
          ["engine hung past its time limit", TIMED_OUT],
          ["permission denied on the socket", DENIED],
          ["context not found", NO_CONTEXT],
        ] as const
      ).flatMap(([what, result]) => [
        {
          name: `${what} at the listing: the removal rejects naming the engine and takes the backend out of service, the record kept`,
          engine: "unreadable" as const,
          script: atListing(result),
          failure: BackendNotRunningError,
          message: DOWN_MESSAGE,
          down: true,
        },
        {
          name: `${what} at the delete: the removal rejects naming the engine and takes the backend out of service, the record kept`,
          engine: "unreadable" as const,
          script: atDelete(result),
          failure: BackendNotRunningError,
          message: DOWN_MESSAGE,
          down: true,
        },
      ]),
      ...(["listing", "delete"] as const).map((where) => ({
        name: `an unknown Docker failure at the ${where}: the removal rejects with Docker's first line, the backend keeps serving, the record kept`,
        engine: "unreadable" as const,
        script: where === "listing" ? atListing(UNKNOWN_FAILURE) : atDelete(UNKNOWN_FAILURE),
        failure: BackendNotRunningError,
        message: "could not be read: docker image",
        also: "something odd happened",
        down: false,
      })),
      {
        name: "docker gone from the PATH at the listing: the removal rejects naming the engine, the record kept",
        engine: "running",
        script: [],
        goneAt: 0,
        failure: BackendNotRunningError,
        message: DOWN_MESSAGE,
      },
      {
        name: "docker gone from the PATH at the delete: the removal rejects naming the engine, the record kept",
        engine: "running",
        script: [...HELD, ...HELD],
        goneAt: 8,
        failure: BackendNotRunningError,
        message: DOWN_MESSAGE,
      },
      ...(
        [
          ["older image store", IN_USE_OLDER_STORE, "unable to remove repository reference"],
          ["containerd image store", IN_USE_CONTAINERD_STORE, "is using its referenced image"],
          [
            "running container",
            IN_USE_RUNNING_CONTAINER,
            "image is being used by running container",
          ],
          [
            "conflict wording no list knows",
            CONFLICT_NEW_WORDING,
            "a refusal worded some other way",
          ],
        ] as const
      ).map(([store, result, words]) => ({
        name: `image in use (${store}), refused by a running engine at the delete: Docker's words, the backend keeps serving, the record kept`,
        engine: "unreadable" as const,
        script: atDelete(result),
        failure: DriverCrashError,
        message: "failed: Error response from daemon: conflict: ",
        also: words,
        down: false,
      })),
      {
        name: "image gone between the listing and the delete: the removal ends as removed",
        engine: "running",
        script: [
          ...atDelete({
            code: 1,
            stderr: "Error response from daemon: No such image: redroid/redroid:14.0.0-latest\n",
            stdout: "",
          }),
          ...inspectAll({}),
        ],
        removed: true,
      },
      {
        name: "not listed: unknown component, the engine never asked",
        engine: "not-listed",
        script: [],
        failure: BadDeviceRequestError,
        message:
          "Unknown component redroid-34; known: redroid-31, redroid-33, redroid-34, redroid-35",
      },
      {
        name: "drained and running: unknown component, the engine never asked",
        engine: "drained-running",
        script: [],
        failure: BadDeviceRequestError,
        message:
          "Unknown component redroid-34; known: redroid-31, redroid-33, redroid-34, redroid-35",
      },
      {
        name: "drained and down: unknown component",
        engine: "drained-down",
        script: [],
        failure: BadDeviceRequestError,
        message:
          "Unknown component redroid-34; known: redroid-31, redroid-33, redroid-34, redroid-35",
      },
      {
        name: "no record of the install: not owned, the engine never asked",
        engine: "running",
        script: [],
        record: false,
        failure: ComponentNotOwnedError,
        message: "Simlock has no record of installing android redroid-34",
      },
      {
        name: "a level simlock has no image of: not owned, the engine never asked",
        engine: "running",
        script: [],
        version: "redroid-99",
        failure: ComponentNotOwnedError,
        message: "Simlock has no record of installing android redroid-99",
      },
    ] as {
      name: string;
      engine: Engine;
      script: ScriptedProcessExpectation[];
      record?: boolean;
      version?: string;
      removed?: true;
      failure?: new (...args: never[]) => Error;
      message?: string;
      again?: true;
      also?: string;
      down?: boolean;
      goneAt?: number;
    }[])(
      "removes redroid-34 through the installer, $name",
      async ({
        again,
        also,
        down,
        engine,
        failure,
        goneAt,
        message,
        record,
        removed,
        script,
        version,
      }) => {
        const { deleted, installer, supervisor } = await installerWith(
          engine,
          script,
          record,
          goneAt,
        );
        if (removed === true) {
          await expect(installer.remove(removal(version))).resolves.toMatchObject({
            outcome: "removed",
          });
          expect(deleted).toEqual(["redroid-34"]);
        } else {
          const error = await installer.remove(removal(version)).catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(failure);
          expect(error).toMatchObject({
            message: expect.stringContaining(message ?? "") as unknown,
          });
          if (also !== undefined) expect((error as Error).message).toContain(also);
          if (down !== undefined) expect(supervisor?.notRunning().includes("redroid")).toBe(down);
          if (again === true) {
            await expect(installer.remove(removal(version))).rejects.toBeInstanceOf(failure);
          }
          expect(deleted).toEqual([]);
        }
        supervisor?.stop();
      },
    );

    it.each([
      { inflight: "hangs", answer: { hangs: true } },
      { inflight: "answers", answer: { result: ABSENT } },
    ])(
      "a close of the installer during a redroid-34 removal, while the removal's docker call $inflight, settles without waiting for that call, starts no docker image rm, ends the removal as closed and keeps the record",
      async ({ answer }) => {
        let stop = (): void => undefined;
        // why: the dispatch's listing runs before the removal holds its signal; the stop arrives during the last call of the driver's own listing, before its `docker image rm`.
        const { deleted, installer, runner } = await installerWith("running", [
          ...HELD,
          ...HELD.slice(0, 3),
          { match: HELD[3]!.match, onSpawn: () => stop(), ...answer },
        ]);
        let closed: PromiseState | undefined;
        stop = () => {
          closed = promiseState(installer.close());
        };
        const removing = installer.remove(removal());
        const removed = promiseState(removing);
        await vi.dynamicImportSettled();

        expect(closed?.state).toBe("fulfilled");
        expect(runner.calls.filter((call) => call.args.includes("rm"))).toEqual([]);
        expect(removed.state).toBe("rejected");
        await expect(removing).rejects.toBeInstanceOf(ComponentInstallerClosedError);
        expect(deleted).toEqual([]);
      },
    );

    it("a close of the installer while docker image rm is running lets that call finish, so the image's record is deleted, component.removed is said and the close settles after the removal", async () => {
      let stop = (): void => undefined;
      const { deleted, installer, removedEvents, runner } = await installerWith("running", [
        ...HELD,
        ...HELD,
        { ...REMOVE_IMAGE, onSpawn: () => stop() },
        ...inspectAll({}),
      ]);
      let closed: PromiseState | undefined;
      const settledOrder: string[] = [];
      stop = () => {
        const closing = installer.close();
        closed = promiseState(closing);
        void closing.then(() => settledOrder.push("close"));
      };
      const removing = installer.remove(removal());
      const removed = promiseState(removing);
      void removing.then(() => settledOrder.push("removal"));
      await vi.dynamicImportSettled();

      expect(settledOrder).toEqual(["removal", "close"]);
      expect(runner.calls.filter((call) => call.args.includes("rm"))).toHaveLength(1);
      expect(deleted).toEqual(["redroid-34"]);
      expect(removedEvents).toHaveLength(1);
      expect(removed.state).toBe("fulfilled");
      expect(closed?.state).toBe("fulfilled");
      // why: a scripted call that is not hanging ignores an aborted signal, so the re-listing after the delete is proved by the options it ran with: none of the calls from `docker image rm` on may carry the stop's signal.
      const rm = runner.calls.findIndex((call) => call.args.includes("rm"));
      expect(runner.calls.slice(rm).map((call) => call.options.signal)).toEqual(
        runner.calls.slice(rm).map(() => undefined),
      );
    });

    it("pulls once for two requests of one image, records the image id and says component.installed, and fails a pull past downloads.timeoutMs with the installer's timeout error", async () => {
      const joined = new ScriptedProcessRunner([
        inspect(TAGS[2]!, false),
        inspect(TAGS[2]!, false),
        pull({ stdoutLines: ["Status: Downloaded"] }),
        inspect(TAGS[2]!, true),
      ]);
      const first = installerOver(joined);
      const both = await Promise.all([
        first.installer.install(request),
        first.installer.install(request),
      ]);

      expect(both.map((answer) => answer.version)).toEqual(["redroid-34", "redroid-34"]);
      expect(joined.calls.filter((call) => call.args[0] === "pull")).toHaveLength(1);
      expect(first.recorded).toEqual([
        {
          installedAt: 1_000,
          platform: "android",
          receipt: { imageId: "sha256:0a61" },
          version: "redroid-34",
        },
      ]);
      expect(first.installed).toEqual([
        expect.objectContaining({
          alreadyPresent: false,
          componentId: "redroid-34",
          platform: "android",
          version: "redroid-34",
        }),
      ]);

      const slow = installerOver(
        new ScriptedProcessRunner([
          inspect(TAGS[2]!, false),
          inspect(TAGS[2]!, false),
          pull({ hangs: true }),
        ]),
      );
      const late = slow.installer.install(request).catch((error: unknown) => error);
      await settle();
      slow.clock.advance(timeoutMs);
      await settle();
      expect(await late).toBeInstanceOf(ComponentInstallTimeoutError);
      expect(slow.recorded).toEqual([]);
    });
  });
});
