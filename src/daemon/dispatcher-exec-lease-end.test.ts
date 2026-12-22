import { describe, expect, it, vi } from "vitest";

import type { PassthroughResolver } from "../core/index.js";
import type {
  ProcessRunner,
  StreamingProcessHandle,
  StreamingProcessResult,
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

  run(): never {
    throw new Error("not used");
  }

  spawn(): never {
    throw new Error("not used");
  }

  spawnStreaming(): StreamingProcessHandle {
    let exit!: (result: StreamingProcessResult) => void;
    const result = new Promise<StreamingProcessResult>((resolve) => {
      exit = resolve;
    });
    const signals: string[] = [];
    this.children.push({ exit, signals });
    return {
      kill: (signal = "SIGTERM") => {
        signals.push(signal);
        if (signal === "SIGKILL") exit({ code: null, signal });
      },
      pid: 4_242,
      wait: () => result,
    };
  }
}

async function leased(overrides: Parameters<typeof buildDispatcher>[0] = {}) {
  const runner = new HeldChildren();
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
    clock.advance(1_000);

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
    expect(stopped).not.toHaveBeenCalled();
    clock.advance(1_000);
    await stop;

    await expect(answer).resolves.toMatchObject({ code: "DAEMON_STOPPING" });
    await expect(exec("later")).resolves.toMatchObject({ code: "DAEMON_STOPPING" });
    expect(runner.children).toHaveLength(1);
  });
});
