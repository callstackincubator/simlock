import { describe, expect, it, vi } from "vitest";

import type { PassthroughResolver } from "../core/index.js";
import {
  NodeProcessRunner,
  type ProcessRunner,
  type StreamingProcessHandle,
  type StreamingProcessResult,
} from "../ports/process/index.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, flush, session } from "./test-dispatcher.js";

const agent = session({ principal: "tok_agent" });

/** why: children that end only when the test says so, and that record each signal. */
class HeldChildren implements ProcessRunner {
  readonly children: {
    readonly signals: string[];
    exit(result: StreamingProcessResult): void;
  }[] = [];

  /** why: `unkillable` models a child the kernel does not end, whatever the signal. */
  constructor(private readonly options: { readonly unkillable?: boolean } = {}) {}

  run(): never {
    throw new Error("not used");
  }

  spawn(): never {
    throw new Error("not used");
  }

  spawnStreaming(): StreamingProcessHandle {
    let settle!: (result: StreamingProcessResult) => void;
    let exited = false;
    const result = new Promise<StreamingProcessResult>((resolve) => {
      settle = resolve;
    });
    const exit = (ended: StreamingProcessResult): void => {
      exited = true;
      settle(ended);
    };
    const signals: string[] = [];
    this.children.push({ exit, signals });
    return {
      get exited() {
        return exited;
      },
      kill: (signal = "SIGTERM") => {
        signals.push(signal);
        if (signal === "SIGKILL" && this.options.unkillable !== true) exit({ code: null, signal });
      },
      pid: 4_242,
      wait: () => result,
    };
  }
}

async function leased(
  overrides: Parameters<typeof buildDispatcher>[0] = {},
  runner = new HeldChildren(),
) {
  const built = await buildDispatcher({
    passthroughTool: "simctl",
    processRunner: runner,
    ...overrides,
  });
  const { dispatcher } = built;
  const grant = (await dispatcher.dispatch(
    "lease.request",
    { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
    agent,
  )) as { lease: { id: string }; device: { id: string } };
  const leaseId = grant.lease.id;
  return {
    ...built,
    deviceState: () =>
      built.registry.snapshot.devices.find((device) => device.id === grant.device.id)?.state,
    exec: (name: string) => {
      const answer = dispatcher
        .dispatch("device.exec", { args: ["spawn", name], leaseId, tool: "simctl" }, agent)
        .then(
          (value) => ({ value }),
          (error: unknown) => ({
            code: classifyError(error),
            details: (error as { details?: unknown }).details,
            message: (error as Error).message,
          }),
        );
      return answer;
    },
    leaseId,
    release: () => dispatcher.dispatch("lease.release", { leaseId }, agent),
    runner,
  };
}

describe("device.exec at the end of its lease", () => {
  it("a release sends every command of the lease SIGTERM, then SIGKILL after 10 s to the one still running, answers each EXEC_LEASE_ENDED, and reclaims the device only after the last is gone", async () => {
    const { clock, deviceState, exec, leaseId, release, runner } = await leased();
    const polite = exec("polite");
    const stubborn = exec("stubborn");
    await vi.waitFor(() => expect(runner.children).toHaveLength(2));

    await release();
    expect(runner.children.map((child) => child.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
    runner.children[0]?.exit({ code: null, signal: "SIGTERM" });
    await expect(polite).resolves.toEqual({
      code: "EXEC_LEASE_ENDED",
      details: { leaseId, reason: "explicit" },
      message: `\`simctl spawn polite\` was stopped: lease ${leaseId} ended (explicit)`,
    });

    clock.advance(9_999);
    await flush();
    expect(runner.children[1]?.signals).toEqual(["SIGTERM"]);
    expect(deviceState()).toBe("reclaiming");

    clock.advance(1);
    await expect(stubborn).resolves.toMatchObject({ code: "EXEC_LEASE_ENDED" });
    expect(runner.children[1]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await vi.waitFor(() => expect(deviceState()).not.toBe("reclaiming"));
  });

  it("a lease that ends while its command is still being resolved answers EXEC_LEASE_ENDED and starts no process", async () => {
    let resolve!: () => void;
    const resolving = new Promise<void>((done) => {
      resolve = done;
    });
    const asked = vi.fn();
    const { exec, leaseId, release, runner } = await leased({
      passthroughOverride: {
        passthrough: async () => {
          asked();
          await resolving;
          return { args: [], command: "simctl", env: {} };
        },
      } as unknown as PassthroughResolver,
    });
    const answer = exec("late");
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());

    await release();
    resolve();

    await expect(answer).resolves.toMatchObject({
      code: "EXEC_LEASE_ENDED",
      message: `\`simctl spawn late\` was not started: lease ${leaseId} ended (explicit)`,
    });
    expect(runner.children).toHaveLength(0);
  });

  it("a command that ended before its lease keeps its exit code, and one already stopped by its time limit keeps EXEC_TIMEOUT", async () => {
    const { clock, exec, release, runner } = await leased({ exec: { timeoutMs: 1_000 } });
    const timedOut = exec("slow");
    await vi.waitFor(() => expect(runner.children).toHaveLength(1));
    clock.advance(1_000);
    await flush();
    const done = exec("done");
    await vi.waitFor(() => expect(runner.children).toHaveLength(2));

    runner.children[1]?.exit({ code: 7, signal: null });
    await release();
    runner.children[0]?.exit({ code: null, signal: "SIGTERM" });

    await expect(done).resolves.toEqual({ value: { exitCode: 7 } });
    await expect(timedOut).resolves.toMatchObject({ code: "EXEC_TIMEOUT" });
    expect(runner.children[0]?.signals).toEqual(["SIGTERM"]);
  });

  it("an expired lease stops its command and names the reason", async () => {
    const { clock, exec, leaseId, runner } = await leased({ lease: { defaultTtlMs: 5_000 } });
    const answer = exec("long");
    await vi.waitFor(() => expect(runner.children).toHaveLength(1));

    clock.advance(5_000);
    await vi.waitFor(() => expect(runner.children[0]?.signals).toEqual(["SIGTERM"]));
    runner.children[0]?.exit({ code: null, signal: "SIGTERM" });

    await expect(answer).resolves.toMatchObject({
      code: "EXEC_LEASE_ENDED",
      details: { leaseId, reason: "expired" },
    });
  });

  it("nuke stops a command with SIGTERM and SIGKILL 1 s later", async () => {
    const { clock, dispatcher, exec, runner } = await leased({ includeNuke: true });
    const answer = exec("long");
    await vi.waitFor(() => expect(runner.children).toHaveLength(1));

    const nuked = dispatcher.dispatch("nuke.run", {}, session({ role: "admin" }));
    await vi.waitFor(() => expect(runner.children[0]?.signals).toEqual(["SIGTERM"]));
    clock.advance(999);
    await flush();
    expect(runner.children[0]?.signals).toEqual(["SIGTERM"]);
    clock.advance(1);

    await expect(answer).resolves.toMatchObject({
      code: "EXEC_LEASE_ENDED",
      details: { reason: "killed" },
    });
    expect(runner.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await nuked;
  });

  it("a stop of the daemon waits for a command it stopped, SIGKILL after 1 s, answers DAEMON_STOPPING, and starts no later one", async () => {
    const { clock, exec, execRuns, runner } = await leased();
    const answer = exec("long");
    await vi.waitFor(() => expect(runner.children).toHaveLength(1));
    const stopped = vi.fn();

    const stop = execRuns.stop().then(stopped);
    await flush();
    expect(runner.children[0]?.signals).toEqual(["SIGTERM"]);
    clock.advance(999);
    await flush();
    expect(runner.children[0]?.signals).toEqual(["SIGTERM"]);
    expect(stopped).not.toHaveBeenCalled();
    clock.advance(1);
    await stop;
    expect(runner.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);

    await expect(answer).resolves.toMatchObject({ code: "DAEMON_STOPPING" });
    await expect(exec("later")).resolves.toMatchObject({ code: "DAEMON_STOPPING" });
    expect(runner.children).toHaveLength(1);
  });

  it("a command no signal ends holds the reclaim for 15 s and a stop of the daemon for 6 s, and no longer", async () => {
    const ending = await leased({}, new HeldChildren({ unkillable: true }));
    void ending.exec("stuck");
    await vi.waitFor(() => expect(ending.runner.children).toHaveLength(1));
    await ending.release();
    // why: in two steps, as the SIGKILL falls due on the way.
    ending.clock.advance(10_000);
    await flush();
    ending.clock.advance(4_999);
    await flush();
    expect(ending.runner.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(ending.deviceState()).toBe("reclaiming");
    ending.clock.advance(1);
    await vi.waitFor(() => expect(ending.deviceState()).not.toBe("reclaiming"));

    const stopping = await leased({}, new HeldChildren({ unkillable: true }));
    void stopping.exec("stuck");
    await vi.waitFor(() => expect(stopping.runner.children).toHaveLength(1));
    const stopped = vi.fn();
    void stopping.execRuns.stop().then(stopped);
    stopping.clock.advance(1_000);
    await flush();
    stopping.clock.advance(4_999);
    await flush();
    expect(stopping.runner.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(stopped).not.toHaveBeenCalled();
    stopping.clock.advance(1);
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  });

  it.each(["lease end", "daemon stop"])(
    "a command that exited while its last output is still being delivered answers its exit code at a %s",
    async (ending) => {
      const processRunner = new NodeProcessRunner();
      const spawned = vi.spyOn(processRunner, "spawnStreaming");
      const { dispatcher, execRuns } = await buildDispatcher({
        passthroughOverride: {
          passthrough: () =>
            Promise.resolve({
              args: ["-e", "process.stdout.write('last'); process.exitCode = 7;"],
              command: process.execPath,
              env: {},
            }),
        } as unknown as PassthroughResolver,
        processRunner,
      });
      const grant = (await dispatcher.dispatch(
        "lease.request",
        { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
        agent,
      )) as { lease: { id: string } };
      let deliver!: () => void;
      const delivered = new Promise<void>((resolve) => {
        deliver = resolve;
      });
      const answer = dispatcher
        .dispatch(
          "device.exec",
          { args: [], leaseId: grant.lease.id, tool: "simctl" },
          session({ onOutput: () => delivered, principal: "tok_agent" }),
        )
        .catch((error: unknown) => classifyError(error));
      await vi.waitFor(
        () => {
          const child = spawned.mock.results[0]?.value as StreamingProcessHandle | undefined;
          expect(child?.exited).toBe(true);
        },
        { interval: 5, timeout: 10_000 },
      );

      const ended =
        ending === "lease end"
          ? dispatcher.dispatch("lease.release", { leaseId: grant.lease.id }, agent)
          : execRuns.stop();
      await flush();
      deliver();

      await expect(answer).resolves.toEqual({ exitCode: 7 });
      await ended;
    },
  );
});
