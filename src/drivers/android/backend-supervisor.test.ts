import { describe, expect, it, vi } from "vitest";

import { advanceUntil } from "../../test-support/advance-until.js";

import { BackendRejectedError } from "../../driver-api/index.js";
import { FakeDriver } from "../../driver-api/testing.js";
import { FakeClock } from "../../ports/clock/index.js";
import { ProcessSpawnError, type ProcessRunner } from "../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/testing.js";
import { FakeTcpProbe } from "../../ports/tcp/index.js";
import { recorded } from "../test-recordings.js";
import { BackendSupervisor } from "./backend-supervisor.js";
import { startRedroidBackend } from "./redroid/index.js";

const INFO = { command: "docker", args: ["info", "--format", "{{.OSType}} {{.Architecture}}"] };
const linux: ScriptedProcessExpectation = { match: INFO, stdoutLines: ["linux aarch64"] };
// why: what docker itself prints for a `--context` it cannot find, as recorded.
const contextNotFound = recorded("docker", ["--context", "simlock-no-such-context", ...INFO.args]);
const unreachable: ScriptedProcessExpectation = {
  match: INFO,
  result: {
    code: 1,
    stderr:
      "failed to connect to the docker API at unix:///colima.sock; check if the path is correct\nsecond line\n",
    stdout: "",
  },
};

function supervisorOver<Runner extends ProcessRunner>(runner: Runner) {
  const clock = new FakeClock();
  const onStarted = vi.fn<(backend: string) => void>();
  const onRejected = vi.fn<(payload: object) => void>();
  const supervisor = new BackendSupervisor({
    clock,
    onRejected,
    onStarted,
    starters: [
      {
        id: "redroid",
        imageTags: false,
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
  return { clock, onRejected, onStarted, runner, supervisor };
}

const DOCKER_ABSENT: ProcessRunner = Object.assign(new ScriptedProcessRunner([]), {
  run: async (command: string, args: readonly string[]): Promise<never> => {
    throw new ProcessSpawnError(command, args);
  },
});

// why: the supervisor's start, its 30 s checks and its once-per-reason events are what a Redroid operator sees when the engine comes and goes; the platform driver's surface reaches them only through a whole discovery, so the cases are driven here with the real Redroid start over a scripted engine.
describe("the Redroid backend starts when the engine answers as Linux, and is skipped with the reason otherwise, checked again every 30 s", () => {
  const startCases = [
    ["the engine answers Linux", [linux], undefined, undefined],
    ["docker is not found", undefined, "docker-missing", "docker was not found on the PATH"],
    [
      "the context is not found",
      [{ match: INFO, result: contextNotFound }],
      "engine-unreachable",
      'Failed to initialize: unable to resolve docker endpoint: context "simlock-no-such-context": context not found: open <home>/.docker/contexts/meta/b600dfd602167c1b83788834cf03b459c36136cd30b7192a192e17e65b2bb2e3/meta.json: no such file or directory',
    ],
    [
      "the engine is unreachable",
      [unreachable],
      "engine-unreachable",
      "failed to connect to the docker API at unix:///colima.sock; check if the path is correct",
    ],
    [
      "the engine is not Linux",
      [{ match: INFO, stdoutLines: ["windows amd64"] }],
      "engine-not-linux",
      "the Docker engine runs windows, not Linux",
    ],
  ] as const;
  const startsOrSaysWhy = async (): Promise<void> => {
    for (const [name, script, reason, message] of startCases) {
      const { onRejected, supervisor } = supervisorOver(
        script === undefined ? DOCKER_ABSENT : new ScriptedProcessRunner([...script]),
      );

      const rejections = await supervisor.start();

      expect(
        supervisor.entries().map((entry) => entry.id),
        name,
      ).toEqual(reason === undefined ? ["redroid"] : []);
      expect(
        rejections.map((rejection) => rejection.payload.reason),
        name,
      ).toEqual(reason === undefined ? [] : [reason]);
      expect(
        rejections.map((rejection) => rejection.payload.message),
        name,
      ).toEqual(message === undefined ? [] : [message]);
      expect(rejections.every((rejection) => rejection.payload.backend === "redroid")).toBe(true);
      expect(onRejected, name).not.toHaveBeenCalled();
      supervisor.stop();
    }
  };

  const retriesEveryThirtySeconds = async (): Promise<void> => {
    const answering = supervisorOver(new ScriptedProcessRunner([unreachable, linux, linux]));
    expect(await answering.supervisor.start()).toHaveLength(1);
    expect(answering.supervisor.entries()).toEqual([]);

    await advanceUntil(answering.clock, () => answering.onStarted.mock.calls.length > 0, {
      stepMs: 30_000,
      withinMs: 30_000,
    });

    expect(answering.onStarted.mock.calls).toEqual([["redroid"]]);
    expect(answering.supervisor.entries().map((entry) => entry.id)).toEqual(["redroid"]);
    expect(answering.onRejected).not.toHaveBeenCalled();

    const stuck = supervisorOver(new ScriptedProcessRunner([unreachable, unreachable]));
    await stuck.supervisor.start();
    await advanceUntil(stuck.clock, () => stuck.runner.calls.length >= 2, {
      stepMs: 30_000,
      withinMs: 30_000,
    });

    expect(stuck.runner.calls).toHaveLength(2);
    expect(stuck.onRejected).not.toHaveBeenCalled();
    expect(stuck.onStarted).not.toHaveBeenCalled();
    answering.supervisor.stop();
    stuck.supervisor.stop();

    const changed = supervisorOver(
      new ScriptedProcessRunner([unreachable, { match: INFO, stdoutLines: ["windows amd64"] }]),
    );
    await changed.supervisor.start();
    await advanceUntil(changed.clock, () => changed.runner.calls.length >= 2, {
      stepMs: 30_000,
      withinMs: 30_000,
    });
    await vi.waitFor(() => expect(changed.onRejected).toHaveBeenCalledTimes(1));
    expect(changed.onRejected).toHaveBeenCalledWith(
      expect.objectContaining({ backend: "redroid", reason: "engine-not-linux" }),
    );
    changed.supervisor.stop();
  };

  const saysNothingAfterStop = async (): Promise<void> => {
    const clock = new FakeClock();
    const onStarted = vi.fn<(backend: string) => void>();
    let finish: (() => void) | undefined;
    let attempts = 0;
    const supervisor = new BackendSupervisor({
      clock,
      onStarted,
      starters: [
        {
          id: "redroid",
          imageTags: false,
          start: async () => {
            attempts += 1;
            if (attempts === 1) throw new BackendRejectedError("engine-unreachable", "down");
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            return new FakeDriver({ availableOsVersions: ["14"], clock, platform: "android" });
          },
        },
      ],
    });
    await supervisor.start();
    await advanceUntil(clock, () => attempts >= 2, { stepMs: 30_000, withinMs: 30_000 });

    supervisor.stop();
    finish?.();
    await vi.dynamicImportSettled();

    expect(onStarted).not.toHaveBeenCalled();
  };

  const drainedStartsForCleanupOnly = async (): Promise<void> => {
    const clock = new FakeClock();
    const onStarted = vi.fn<(backend: string) => void>();
    const onDrainedStarted = vi.fn<(backend: string) => void>();
    const onRejected = vi.fn<(payload: object) => void>();
    let attempts = 0;
    const supervisor = new BackendSupervisor({
      clock,
      onDrainedStarted,
      onRejected,
      onStarted,
      starters: [
        {
          drained: true,
          id: "old",
          imageTags: false,
          saveRefusal: "cannot be saved",
          start: async () => {
            attempts += 1;
            if (attempts === 1) throw new BackendRejectedError("engine-unreachable", "down");
            return new FakeDriver({ availableOsVersions: ["14"], clock, platform: "android" });
          },
        },
      ],
    });

    expect(await supervisor.start(), "a drained backend that cannot start says nothing").toEqual(
      [],
    );
    expect(supervisor.drainedNotRunning()).toEqual(["old"]);
    expect(supervisor.saveRefusalOf("old"), "the refusal needs no engine").toBe("cannot be saved");

    await advanceUntil(clock, () => onDrainedStarted.mock.calls.length > 0, {
      stepMs: 30_000,
      withinMs: 30_000,
    });
    expect(onDrainedStarted.mock.calls).toEqual([["old"]]);
    expect(supervisor.drainedEntries().map((entry) => entry.id)).toEqual(["old"]);
    expect(supervisor.entries(), "a drained backend is never one that leases").toEqual([]);
    expect(supervisor.notRunning()).toEqual([]);

    supervisor.markDown("old", new BackendRejectedError("engine-unreachable", "down"));
    expect(supervisor.drainedNotRunning()).toEqual(["old"]);
    await advanceUntil(clock, () => onDrainedStarted.mock.calls.length > 1, {
      stepMs: 30_000,
      withinMs: 30_000,
    });
    expect(onDrainedStarted.mock.calls, "its engine back starts it again").toHaveLength(2);
    expect(onStarted).not.toHaveBeenCalled();
    expect(onRejected).not.toHaveBeenCalled();
    supervisor.stop();
  };

  it("starts when the engine answers as Linux, is skipped with the reason otherwise, is tried again after each 30 s, says a reason once, says nothing of a start that ends after stop, and starts a drained backend again for cleanup only without a word", async () => {
    await startsOrSaysWhy();
    await retriesEveryThirtySeconds();
    await saysNothingAfterStop();
    await drainedStartsForCleanupOnly();
  });
});
