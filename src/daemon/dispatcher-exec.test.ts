import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PassthroughRefusedError, toDriverDevice } from "../driver-api/index.js";
import { type PassthroughResolver } from "../core/index.js";
import {
  ExecOutputDeliveryStalledError,
  NodeProcessRunner,
  ProcessSpawnError,
  type ProcessRunner,
  type StreamingProcessHandle,
} from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { NodeProcessSupervisor } from "../ports/supervision/index.js";
import { LeaseFilesError } from "../lease-files/index.js";
import { classifyError } from "./error-code.js";
import { FakeDriver } from "../driver-api/testing.js";
import { buildDispatcher, flush, session } from "./test-dispatcher.js";

interface RecordedPassthrough {
  readonly args: readonly string[];
  readonly context: unknown;
  readonly device: unknown;
  readonly tool: string;
}

function recordingResolver(
  calls: RecordedPassthrough[],
  answer: () => Promise<unknown> = () =>
    Promise.resolve({ args: ["list", "devices"], command: "simctl", env: {} }),
): PassthroughResolver {
  const resolver = {
    passthrough: (tool: string, device: unknown, args: readonly string[], context?: unknown) => {
      calls.push({ args, context, device, tool });
      return answer();
    },
  };
  return resolver as unknown as PassthroughResolver;
}

type LeaseFilesOverride = NonNullable<
  NonNullable<Parameters<typeof buildDispatcher>[0]>["leaseFiles"]
>;

describe("Dispatcher: device.exec", () => {
  const command = { args: ["--set", "/root", "list", "devices"], command: "simctl" };

  async function withLease(overrides: Parameters<typeof buildDispatcher>[0] = {}): Promise<{
    readonly dispatcher: Awaited<ReturnType<typeof buildDispatcher>>["dispatcher"];
    readonly clock: FakeClock;
    readonly leaseId: string;
  }> {
    const built = await buildDispatcher({ passthroughTool: "simctl", ...overrides });
    const grant = await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_agent" }),
    );
    return {
      clock: built.clock,
      dispatcher: built.dispatcher,
      leaseId: (grant as { lease: { id: string } }).lease.id,
    };
  }

  it("runs the driver-resolved command and answers its exit code", async () => {
    const runner = new ScriptedProcessRunner([
      { match: command, result: { code: 3, stderr: "", stdout: "" } },
    ]);
    const { dispatcher, leaseId } = await withLease({ processRunner: runner });

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "simctl" },
        session({ principal: "tok_agent" }),
      ),
    ).resolves.toEqual({ exitCode: 3 });

    expect(runner.calls[0]).toMatchObject({
      args: ["--set", "/root", "list", "devices"],
      command: "simctl",
      options: { env: { PATH: "/usr/bin", SIMLOCK_SCOPED: "1" } },
    });
  });

  it("streams stdout and stderr chunks to the session in arrival order, unjoined", async () => {
    const runner = new ScriptedProcessRunner([
      {
        chunks: [
          { chunk: "first", stream: "stdout" },
          { chunk: "warning\n", stream: "stderr" },
          { chunk: " and second\n", stream: "stdout" },
        ],
        match: command,
      },
    ]);
    const { dispatcher, leaseId } = await withLease({ processRunner: runner });
    const seen: string[] = [];

    await dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({
        onOutput: (stream, chunk) => {
          seen.push(`${stream}:${chunk}`);
        },
        principal: "tok_agent",
      }),
    );

    expect(seen).toEqual(["stdout:first", "stderr:warning\n", "stdout: and second\n"]);
  });

  it("spawns without a key of the daemon's environment that the command's unsetEnv names, and keeps every other key and the command's own env", async () => {
    const runner = new ScriptedProcessRunner([{ match: command }]);
    const resolver = recordingResolver([], () =>
      Promise.resolve({
        args: command.args,
        command: command.command,
        env: { SIMLOCK_SCOPED: "1" },
        unsetEnv: ["ANDROID_ADB_SERVER_ADDRESS", "ANDROID_SERIAL"],
      }),
    );
    const { dispatcher, leaseId } = await withLease({
      execEnv: {
        ANDROID_ADB_SERVER_ADDRESS: "other-host",
        ANDROID_SERIAL: "someone-elses-phone",
        PATH: "/usr/bin",
        UNRELATED: "kept",
      },
      passthroughOverride: resolver,
      processRunner: runner,
    });

    await dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );

    const env = runner.calls[0]?.options.env;
    expect(env).toEqual({ PATH: "/usr/bin", SIMLOCK_SCOPED: "1", UNRELATED: "kept" });
  });

  it("hands the request's stdin to the process runner as the command's input", async () => {
    const runner = new ScriptedProcessRunner([{ match: command }]);
    const { dispatcher, leaseId } = await withLease({ processRunner: runner });

    await dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, stdin: "yes\n", tool: "simctl" },
      session({ principal: "tok_agent" }),
    );

    expect(runner.calls[0]?.options.input).toBe("yes\n");
  });

  it("refuses stdin and stdinFile together with BAD_REQUEST and spawns nothing", async () => {
    const runner = new ScriptedProcessRunner([{ match: command }]);
    const calls: RecordedPassthrough[] = [];
    const { dispatcher, leaseId } = await withLease({
      passthroughOverride: recordingResolver(calls, () =>
        Promise.resolve({ args: ["--set", "/root", "list", "devices"], command: "simctl" }),
      ),
      processRunner: runner,
    });
    const run = (extra: Record<string, string>) =>
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "simctl", ...extra },
        session({ principal: "tok_agent" }),
      );

    await expect(run({ stdin: "yes\n" })).resolves.toEqual({ exitCode: 0 });
    const spawned = runner.calls.length;
    const asked = calls.length;

    const refusal = await run({ stdin: "yes\n", stdinFile: "fixture.tar" }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refusal).toMatchObject({ message: "Give stdin or stdinFile, not both" });
    expect(classifyError(refusal)).toBe("BAD_REQUEST");
    expect(runner.calls).toHaveLength(spawned);
    expect(calls).toHaveLength(asked);
  });

  it("stops the command and fails with STDIN_FILE_FAILED when the stdinFile cannot be read to its end", async () => {
    const oneMiB = 1024 * 1024;
    for (const bytes of [oneMiB, 0]) {
      let closed = false;
      const runner = new ScriptedProcessRunner([{ hangs: true, match: command }]);
      const { dispatcher, leaseId } = await withLease({
        leaseFiles: {
          folderOf: () => Promise.resolve("/lease-folder"),
          openFile: (_grant, name) =>
            Promise.resolve({
              close: () => {
                closed = true;
                return Promise.resolve();
              },
              name,
              read: () => {
                let sent = 0;
                return new ReadableStream<Uint8Array>({
                  pull(controller) {
                    if (sent >= bytes) {
                      controller.error(new Error("disk went away"));
                      return;
                    }
                    controller.enqueue(new Uint8Array(bytes));
                    sent += bytes;
                  },
                });
              },
              size: bytes,
            }),
        },
        processRunner: runner,
      });

      let settled = false;
      const outcome = dispatcher
        .dispatch(
          "device.exec",
          { args: ["list", "devices"], leaseId, stdinFile: "fixture.tar", tool: "simctl" },
          session({ principal: "tok_agent" }),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          settled = true;
        });
      await flush();
      expect(settled).toBe(true);
      const failure = await outcome;

      expect(classifyError(failure)).toBe("STDIN_FILE_FAILED");
      expect(failure).toMatchObject({
        details: { bytesRead: bytes, name: "fixture.tar" },
        message: `Reading fixture.tar failed after ${String(bytes)} bytes; the command was stopped`,
      });
      expect(closed).toBe(true);
    }
  });

  it("answers UNKNOWN_LEASE for a lease that ended or a folder that vanished before the spawn, UNKNOWN_FILE for a stdinFile deleted before the open, and NOT_A_FILE for a stdinFile that names a folder", async () => {
    const ended = () =>
      Promise.reject(new LeaseFilesError("UNKNOWN_LEASE", "Unknown lease: x", { leaseId: "x" }));
    const cases: readonly [string, LeaseFilesOverride, boolean, string][] = [
      [
        "folderOf on an ended grant",
        { folderOf: ended, openFile: () => Promise.reject(new Error("unused")) },
        false,
        "UNKNOWN_LEASE",
      ],
      [
        "spawn after the lease ended",
        {
          folderOf: vi.fn().mockResolvedValueOnce("/gone").mockImplementation(ended),
          openFile: () => Promise.reject(new Error("unused")),
        },
        false,
        "UNKNOWN_LEASE",
      ],
      [
        "open of a file deleted after the listing",
        {
          folderOf: () => Promise.resolve("/lease-folder"),
          openFile: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
        },
        true,
        "UNKNOWN_FILE",
      ],
      [
        "open of a name that holds a folder",
        {
          folderOf: () => Promise.resolve("/lease-folder"),
          openFile: () =>
            Promise.reject(
              new LeaseFilesError("NOT_A_FILE", "fixture.tar is a folder, not a file", {
                name: "fixture.tar",
              }),
            ),
        },
        true,
        "NOT_A_FILE",
      ],
    ];
    for (const [title, leaseFiles, withFile, code] of cases) {
      const spawnFails: ProcessRunner = {
        run: () => Promise.reject(new Error("unused")),
        spawn: () => {
          throw new Error("unused");
        },
        spawnStreaming: () => {
          throw new ProcessSpawnError("simctl", []);
        },
      };
      const { dispatcher, leaseId } = await withLease({ leaseFiles, processRunner: spawnFails });

      const failure = await dispatcher
        .dispatch(
          "device.exec",
          {
            args: ["list", "devices"],
            leaseId,
            ...(withFile ? { stdinFile: "fixture.tar" } : {}),
            tool: "simctl",
          },
          session({ principal: "tok_agent" }),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(classifyError(failure), title).toBe(code);
    }
  });

  it("kills a command that outruns exec.timeoutMs and fails with EXEC_TIMEOUT", async () => {
    const runner = new ScriptedProcessRunner([{ hangs: true, match: command }]);
    const { clock, dispatcher, leaseId } = await withLease({
      exec: { timeoutMs: 1_000 },
      processRunner: runner,
    });

    const pending = dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );
    await flush();
    clock.advance(1_000);

    await expect(pending).rejects.toMatchObject({ code: "EXEC_TIMEOUT" });
  });

  it("gates an agent session on the lease it owns, and refuses any requesterId it sends outright (round 4, F4)", async () => {
    const runner = new ScriptedProcessRunner([{ match: command }]);
    const { dispatcher, leaseId } = await withLease({ processRunner: runner });

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "simctl" },
        session({ principal: "tok_other", role: "agent" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, requesterId: "tok_agent", tool: "simctl" },
        session({ principal: "tok_other", role: "agent" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(runner.calls).toEqual([]);

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, requesterId: "someone-else", tool: "simctl" },
        session({ principal: "tok_agent", role: "agent" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, requesterId: "tok_agent", tool: "simctl" },
        session({ principal: "tok_agent", role: "agent" }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(runner.calls).toEqual([]);

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "simctl" },
        session({ principal: "tok_agent", role: "agent" }),
      ),
    ).resolves.toEqual({ exitCode: 0 });
  });

  it("holds an admin session to the lease's requester instead of letting it bypass", async () => {
    const runner = new ScriptedProcessRunner([{ match: command }]);
    const { dispatcher, leaseId } = await withLease({ processRunner: runner });
    const admin = session({ principal: "gw:instance-1", role: "admin" });

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "simctl" },
        admin,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, requesterId: "someone-else", tool: "simctl" },
        admin,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(runner.calls).toEqual([]);

    await expect(
      dispatcher.dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, requesterId: "tok_agent", tool: "simctl" },
        admin,
      ),
    ).resolves.toEqual({ exitCode: 0 });
  });

  it.each([
    { args: ["devices"], message: /No driver provides a adb passthrough/, tool: "adb" },
    { args: [], message: /No driver provides a bash passthrough/, tool: "bash" },
  ])(
    "refuses a tool no driver claims ($tool) with UNKNOWN_PASSTHROUGH_TOOL, not BAD_REQUEST",
    async ({ args, message, tool }) => {
      // why: a well-formed request for a wrapper this daemon has no driver for is not a malformed
      // one -- same distinction `driver.passthrough` draws, and the same error code.
      const runner = new ScriptedProcessRunner([]);
      const { dispatcher, leaseId } = await withLease({ processRunner: runner });

      const error = await dispatcher
        .dispatch("device.exec", { args, leaseId, tool }, session({ principal: "tok_agent" }))
        .then(
          () => undefined,
          (rejected: unknown) => rejected,
        );

      expect(classifyError(error)).toBe("UNKNOWN_PASSTHROUGH_TOOL");
      expect((error as Error).message).toMatch(message);
      expect(runner.calls).toEqual([]);
    },
  );

  it("passes the lease's driver device to passthrough for device.exec and no device for driver.passthrough", async () => {
    const calls: RecordedPassthrough[] = [];
    const built = await buildDispatcher({
      passthroughOverride: recordingResolver(calls),
      processRunner: new ScriptedProcessRunner([
        { match: { args: ["list", "devices"], command: "simctl" } },
      ]),
    });
    const grant = (await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_agent" }),
    )) as { lease: { id: string } };
    const lease = built.registry.snapshot.leases.find(
      (candidate) => candidate.id === grant.lease.id,
    );
    const record = built.registry.snapshot.devices.find((device) => device.id === lease?.deviceId);
    if (record === undefined) throw new Error("granted device is not in the registry");

    // why: one after the other, so the order of `calls` is the order of the requests, not of the lease folder's lookup.
    const settled = [
      await Promise.allSettled([
        built.dispatcher.dispatch(
          "device.exec",
          { args: ["list", "devices"], leaseId: grant.lease.id, tool: "simctl" },
          session({ principal: "tok_agent" }),
        ),
      ]),
      await Promise.allSettled([
        built.dispatcher.dispatch(
          "driver.passthrough",
          { args: ["list", "devices"], tool: "simctl" },
          session({ principal: "tok_agent" }),
        ),
      ]),
    ].flat();

    expect(calls.map((call) => call.device)).toEqual([toDriverDevice(record), undefined]);
    expect(calls[0]?.device).toMatchObject({ deviceId: record.driverDeviceId, physical: false });
    expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
  });

  it("answers PASSTHROUGH_REFUSED on device.exec and driver.passthrough when passthrough rejects, and device.exec spawns nothing", async () => {
    const calls: RecordedPassthrough[] = [];
    const runner = new ScriptedProcessRunner([]);
    const { dispatcher, leaseId } = await withLease({
      passthroughOverride: recordingResolver(calls, () =>
        Promise.reject(new PassthroughRefusedError("devicectl", "Refusing `simlock devicectl`.")),
      ),
      processRunner: runner,
    });

    const exec = await dispatcher
      .dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId, tool: "devicectl" },
        session({ principal: "tok_agent" }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    const direct = await dispatcher
      .dispatch(
        "driver.passthrough",
        { args: ["list", "devices"], tool: "devicectl" },
        session({ principal: "tok_agent" }),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(calls.map((call) => call.tool)).toEqual(["devicectl", "devicectl"]);
    expect(exec).toBeInstanceOf(PassthroughRefusedError);
    expect(classifyError(exec)).toBe("PASSTHROUGH_REFUSED");
    expect(direct).toBeInstanceOf(PassthroughRefusedError);
    expect(classifyError(direct)).toBe("PASSTHROUGH_REFUSED");
    expect(runner.calls).toEqual([]);
  });

  it("answers UNKNOWN_LEASE and resolves no command when device.exec names no lease", async () => {
    const calls: RecordedPassthrough[] = [];
    const runner = new ScriptedProcessRunner([]);
    const { dispatcher } = await withLease({
      passthroughOverride: recordingResolver(calls),
      processRunner: runner,
    });

    const error = await dispatcher
      .dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId: "lse_gone", tool: "simctl" },
        session({ principal: "tok_agent" }),
      )
      .then(
        () => undefined,
        (rejected: unknown) => rejected,
      );

    expect(classifyError(error)).toBe("UNKNOWN_LEASE");
    expect((error as Error).message).toMatch(/Unknown lease: lse_gone/);
    expect(calls).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it("answers UNKNOWN_LEASE and resolves no command when the lease's device record is gone", async () => {
    const calls: RecordedPassthrough[] = [];
    const runner = new ScriptedProcessRunner([]);
    const built = await buildDispatcher({
      passthroughOverride: recordingResolver(calls),
      processRunner: runner,
    });
    const grant = (await built.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" },
      session({ principal: "tok_agent" }),
    )) as { lease: { id: string } };
    const snapshot = built.registry.snapshot;
    expect(snapshot.leases.map((lease) => lease.id)).toEqual([grant.lease.id]);
    vi.spyOn(built.registry, "snapshot", "get").mockReturnValue({ ...snapshot, devices: [] });

    const error = await built.dispatcher
      .dispatch(
        "device.exec",
        { args: ["list", "devices"], leaseId: grant.lease.id, tool: "simctl" },
        session({ principal: "tok_agent" }),
      )
      .then(
        () => undefined,
        (rejected: unknown) => rejected,
      );

    expect(classifyError(error)).toBe("UNKNOWN_LEASE");
    expect(calls).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it("tells the driver there is no terminal, so it can refuse what needs one, and where the lease's folder is", async () => {
    const seen: unknown[] = [];
    const { dispatcher, leaseId } = await withLease({
      leaseFiles: {
        folderOf: () => Promise.resolve("/lease-folder"),
        openFile: () => Promise.reject(new Error("unused")),
      },
      passthroughContextSink: seen,
      processRunner: new ScriptedProcessRunner([{ match: command }]),
    });

    await dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );
    await dispatcher.dispatch(
      "driver.passthrough",
      { args: ["list", "devices"], tool: "simctl" },
      session({ principal: "tok_agent" }),
    );

    expect(seen).toEqual([
      { hasTerminal: false, leaseFolder: "/lease-folder", platform: "ios" },
      undefined,
    ]);
  });

  it("escalates to SIGKILL when a timed-out command ignores SIGTERM", async () => {
    const runner = new ScriptedProcessRunner([
      { hangs: true, ignoresSigterm: true, match: command },
    ]);
    const { clock, dispatcher, leaseId } = await withLease({
      exec: { timeoutMs: 1_000 },
      processRunner: runner,
    });

    const pending = dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );
    await flush();
    let settled = false;
    void pending.catch(() => (settled = true));

    clock.advance(1_000);
    await flush();
    expect(settled).toBe(false);

    clock.advance(10_000);
    await flush();
    expect(settled).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "EXEC_TIMEOUT" });
  });

  it("resolves with the exit code, not EXEC_TIMEOUT, when the command finishes before the timeout timer's callback runs -- even scheduled in the same synchronous burst", async () => {
    // why: `Promise.race([waited, expired])` -- not a flag either callback sets -- is what this
    // proves the value of: `handle.finish(7)` and `clock.advance(1_000)` are both called here
    // synchronously, one right after the other, with nothing in between observing either
    // settle. A flag-based implementation (`let timedOut = false; timer sets it`) would be at
    // the mercy of which of these two statements a maintainer wrote first, and get it wrong
    // for whichever settles second; `Promise.race` instead answers from whichever promise
    // *actually* settled first, in the order the two calls below run it -- unaffected by which
    // of `waited`/`expired` the `Promise.race([...])` array happens to list first.
    const clock = new FakeClock(1_000);
    const handle = new SettleOnCueHandle();
    const { dispatcher, leaseId } = await withLease({
      clock,
      exec: { timeoutMs: 1_000 },
      processRunner: { spawnStreaming: () => handle } as unknown as ProcessRunner,
    });

    const pending = dispatcher.dispatch(
      "device.exec",
      { args: ["list", "devices"], leaseId, tool: "simctl" },
      session({ principal: "tok_agent" }),
    );
    await flush();

    handle.finish(7);
    clock.advance(1_000);

    await expect(pending).resolves.toEqual({ exitCode: 7 });
    expect(handle.signals).toEqual([]);
  });

  describe("output delivered across a real exit, against a real NodeProcessRunner", () => {
    // why: `ScriptedProcessRunner` can't reproduce this class of defect: its scripted handle always
    // awaits a chunk's delivery before it will settle at all, so it cannot model "the child has
    // already exited and closed its pipe while a chunk's delivery to a slow consumer is still
    // outstanding" -- exactly the state a real OS pipe can be in (verified against real Node:
    // `close` can fire in the same tick as the `data` event for a chunk this process runner
    // just paused on). `#execDevice` (`server-requests.ts`) and the HTTP exec route (`app-lease-routes.ts`) both just
    // hand their transport's own backpressured `onOutput` straight to this same dispatcher
    // call, so a real reproduction here against a real child process is the one place this
    // defect -- and its fix, in `NodeStreamingProcessHandle` -- is actually exercised, for
    // both transports at once.
    function realCommand(script: string): PassthroughResolver {
      return recordingResolver([], () =>
        Promise.resolve({ args: ["-e", script], command: process.execPath, env: {} }),
      );
    }
    // why: the 30 s per-test timeouts below are hang guards, not speed claims: the stalled-delivery
    // cases pass a 100 ms exit deferral cap to the real runner instead of waiting out its 5 s
    // default, and a short guard would leave one slow child-process spawn on a busy machine
    // between it and a false failure.

    it("delivers every chunk in full, in order, as text or as bytes, even when the child starts late and one delivery stalls past the exit grace window", async () => {
      for (const output of ["text", "bytes"] as const) {
        const folder = mkdtempSync(join(tmpdir(), "simlock-exec-"));
        try {
          const go = join(folder, "go");
          const seen: (string | Uint8Array)[] = [];
          let releaseFirst!: () => void;
          const firstDelivery = new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          const processRunner = new NodeProcessRunner({
            exitDeferralCapMs: 30_000,
            exitGraceMs: 300,
          });
          const spawned = vi.spyOn(processRunner, "spawnStreaming");
          // why: the child writes its second chunk only once the test holds the first, so a slow
          // start or a busy event loop can neither skip the stalled state nor merge the two chunks;
          // the 15 s exit is an orphan guard.
          const { dispatcher, leaseId } = await withLease({
            passthroughOverride: realCommand(
              "const fs = require('node:fs');" +
                "process.stdout.write('before-exit-A');" +
                "setTimeout(() => process.exit(1), 15000);" +
                "setInterval(() => { if (fs.existsSync(" +
                JSON.stringify(go) +
                ")) { process.stdout.write('before-exit-B'); process.exit(0); } }, 10);",
            ),
            processRunner,
          });

          const pending = dispatcher.dispatch(
            "device.exec",
            { args: [], leaseId, tool: "simctl", ...(output === "bytes" ? { output } : {}) },
            session({
              onOutput: (_stream, chunk) => {
                seen.push(chunk);
                // why: only the first chunk's delivery stalls, past the 300 ms exit grace window
                // this handle used to settle on regardless.
                return seen.length === 1 ? firstDelivery : undefined;
              },
              principal: "tok_agent",
            }),
          );

          const texts = () =>
            seen.map((chunk) =>
              typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
            );
          await vi.waitFor(() => expect(texts()).toEqual(["before-exit-A"]), {
            interval: 10,
            timeout: 10_000,
          });
          writeFileSync(go, "");
          const child = spawned.mock.results[0]?.value as { readonly pid: number };
          const supervisor = new NodeProcessSupervisor({
            platform: process.platform,
            processRunner,
          });
          await vi.waitFor(() => expect(supervisor.isAlive(child.pid)).toBe(false), {
            interval: 10,
            timeout: 10_000,
          });
          // why: the exit grace starts at the child's exit, so this sleep starts there too; a
          // correct runner never settles in it, so a slow host cannot fail it.
          await new Promise((resolve) => setTimeout(resolve, 600));
          let settledEarly = false;
          void pending.then(() => {
            settledEarly = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(
            settledEarly,
            "device.exec resolved while a chunk's delivery was still pending -- output after it may have been dropped",
          ).toBe(false);

          releaseFirst();
          await expect(pending).resolves.toEqual({ exitCode: 0 });
          expect(texts()).toEqual(["before-exit-A", "before-exit-B"]);
          expect(seen.every((chunk) => (typeof chunk === "string") === (output === "text"))).toBe(
            true,
          );
        } finally {
          rmSync(folder, { force: true, recursive: true });
        }
      }
    }, 30_000);

    it("hands each chunk of both streams over as the child's raw bytes when asked for bytes, a 4 MiB output whole, as text otherwise, and refuses another value before anything runs", async () => {
      const script =
        "process.stdout.write(Buffer.from('89504e47ff80', 'hex'));" +
        "process.stderr.write(Buffer.from('ff', 'hex'));";
      const run = async (extra: Record<string, string>) => {
        const processRunner = new NodeProcessRunner();
        const spawned = vi.spyOn(processRunner, "spawnStreaming");
        const { dispatcher, leaseId } = await withLease({
          passthroughOverride: realCommand(script),
          processRunner,
        });
        const seen: Record<"stdout" | "stderr", (string | Uint8Array)[]> = {
          stderr: [],
          stdout: [],
        };
        const outcome = await dispatcher
          .dispatch(
            "device.exec",
            { args: [], leaseId, tool: "simctl", ...extra },
            session({
              onOutput: (stream, chunk) => {
                seen[stream].push(chunk);
              },
              principal: "tok_agent",
            }),
          )
          .then(
            (result) => result,
            (error: unknown) => error,
          );
        return { outcome, seen, spawned };
      };
      const joined = (chunks: (string | Uint8Array)[]): string | Uint8Array =>
        typeof chunks[0] === "string"
          ? chunks.join("")
          : new Uint8Array(Buffer.concat(chunks as Uint8Array[]));

      const bytes = await run({ output: "bytes" });
      expect(bytes.outcome).toEqual({ exitCode: 0 });
      expect(joined(bytes.seen.stdout)).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x80]),
      );
      expect(joined(bytes.seen.stderr)).toEqual(new Uint8Array([0xff]));
      for (const extra of [{}, { output: "text" }]) {
        const text = await run(extra);
        expect(text.outcome).toEqual({ exitCode: 0 });
        expect(joined(text.seen.stdout)).toBe("\ufffdPNG\ufffd\ufffd");
        expect(joined(text.seen.stderr)).toBe("\ufffd");
      }

      const refused = await run({ output: "binary" });
      expect(classifyError(refused.outcome)).toBe("BAD_REQUEST");
      expect(refused.spawned).not.toHaveBeenCalled();

      // why: a screenshot or a pulled file is megabytes, and the push carrying a chunk is capped at 8 MiB as base64 by the gateway's worker link.
      const large = new NodeProcessRunner();
      const { dispatcher, leaseId } = await withLease({
        passthroughOverride: realCommand(
          "process.stdout.write(Buffer.alloc(4 * 1024 * 1024, 0xab));",
        ),
        processRunner: large,
      });
      let total = 0;
      let largest = 0;
      let wrong = 0;
      await dispatcher.dispatch(
        "device.exec",
        { args: [], leaseId, output: "bytes", tool: "simctl" },
        session({
          onOutput: (_stream, chunk) => {
            const bytes = chunk as Uint8Array;
            total += bytes.length;
            largest = Math.max(largest, Buffer.from(bytes).toString("base64").length);
            wrong += bytes.filter((byte) => byte !== 0xab).length;
          },
          principal: "tok_agent",
        }),
      );
      expect(total).toBe(4 * 1024 * 1024);
      expect(wrong).toBe(0);
      expect(largest).toBeLessThan(8 * 1024 * 1024);
    });

    it("fails device.exec loudly, rather than answering a truncated exit code, when a chunk's delivery never resolves", async () => {
      const { dispatcher, leaseId } = await withLease({
        passthroughOverride: realCommand("process.stdout.write('stuck'); process.exit(0);"),
        processRunner: new NodeProcessRunner({ exitDeferralCapMs: 100 }),
      });

      const pending = dispatcher.dispatch(
        "device.exec",
        { args: [], leaseId, tool: "simctl" },
        session({
          onOutput: () =>
            new Promise<void>(() => {
              // why: A consumer whose backpressure never clears -- a dead SSE write, a socket that
              // never drains.
            }),
          principal: "tok_agent",
        }),
      );

      await expect(pending).rejects.toThrow(ExecOutputDeliveryStalledError);
    }, 30_000);

    it("reports EXEC_TIMEOUT, not the stalled-delivery error it provokes, when a consumer that stopped reading is why the command outran its timeout", async () => {
      const processRunner = new NodeProcessRunner({ exitDeferralCapMs: 100 });
      const spawned = vi.spyOn(processRunner, "spawnStreaming");
      const { clock, dispatcher, leaseId } = await withLease({
        exec: { timeoutMs: 50 },
        passthroughOverride: realCommand(
          "process.stdout.write('x'); setTimeout(() => process.exit(1), 15_000);",
        ),
        processRunner,
      });
      const seen: (string | Uint8Array)[] = [];

      const pending = dispatcher.dispatch(
        "device.exec",
        { args: [], leaseId, tool: "simctl" },
        session({
          onOutput: (_stream, chunk) => {
            seen.push(chunk);
            return new Promise<void>(() => {
              // why: Never resolves: the stream is paused on this chunk's delivery for the rest
              // of the test, exactly as a client that opened the stream and stopped reading
              // would leave it.
            });
          },
          principal: "tok_agent",
        }),
      );

      // why: the timeout must expire with a delivery pending, so wait for the chunk, not a fixed
      // time a slow child start would outrun. The child ends itself after 15 s if never killed.
      await vi.waitFor(() => expect(seen).toEqual(["x"]), { interval: 10, timeout: 10_000 });
      clock.advance(50);

      await expect(pending).rejects.toMatchObject({ code: "EXEC_TIMEOUT" });
      // why: the answer above proves something only when the command's own outcome was the
      // stalled delivery; without one, any timeout gives the same answer.
      const child = spawned.mock.results[0]?.value as StreamingProcessHandle;
      await expect(child.wait()).rejects.toThrow(ExecOutputDeliveryStalledError);
    }, 30_000);
  });
});

class SettleOnCueHandle {
  readonly pid = 99;
  readonly signals: string[] = [];
  #resolve!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly #result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      this.#resolve = resolve;
    },
  );

  finish(code: number): void {
    this.#resolve({ code, signal: null });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.signals.push(signal);
  }

  wait(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.#result;
  }
}

describe("Dispatcher: device.add and device.remove", () => {
  const admin = () => session({ principal: "tok_operator", role: "admin" });
  const UDID = "00008110-001A2B3C4D5E";

  async function withEnrollment() {
    return buildDispatcher({
      driverOptions: {
        physicalDevices: [
          {
            apps: ["a", "b"],
            class: "tablet",
            ids: [UDID, "ALIAS"],
            model: "iPad",
            osVersion: "18.5",
          },
          { ids: ["LOCKED"], refusal: { message: "locked: unlock it", reason: "locked" } },
        ],
      },
      includeEnrollment: true,
    });
  }

  it("enrolls a device, answering with the registry ID, the canonical ID and what was read, and removes it by its canonical ID", async () => {
    const { dispatcher, registry } = await withEnrollment();

    const added = await dispatcher.dispatch(
      "device.add",
      { id: "ALIAS", platform: "ios" },
      admin(),
    );
    const removed = await dispatcher.dispatch("device.remove", { id: UDID }, admin());

    expect(added).toEqual({
      appCount: 2,
      class: "tablet",
      driverDeviceId: UDID,
      id: registry.snapshot.devices[0]?.id,
      model: "iPad",
      osVersion: "18.5",
      platform: "ios",
      reenrolled: false,
      tags: [],
    });
    expect(removed).toEqual({ driverDeviceId: UDID, id: registry.snapshot.devices[0]?.id });
    expect(registry.snapshot.devices[0]?.state).toBe("deleted");
  });

  it("enrolls a phone with tags in order; a re-enrolment keeps them unless it names tags, which replace them", async () => {
    const { dispatcher, registry } = await withEnrollment();
    const enrol = (tags?: string[]) =>
      dispatcher.dispatch(
        "device.add",
        { id: UDID, platform: "ios", ...(tags === undefined ? {} : { tags }) },
        admin(),
      );
    const steps = [
      { call: ["public-net"], answered: ["public-net"] },
      { call: undefined, answered: ["public-net"] },
      { call: ["eu-west", "a-first"], answered: ["eu-west", "a-first"] },
      { call: [], answered: [] },
    ];

    for (const { call, answered } of steps) {
      const added = await enrol(call);

      expect(added.tags).toEqual(answered);
      const stored = registry.snapshot.devices[0];
      expect(stored?.physical === true ? (stored.tags ?? []) : undefined).toEqual(answered);
    }
  });

  it("device tag replaces a phone's tags with the names given, by its id or the UDID typed at enrolment, and none clears them", async () => {
    const { dispatcher, registry } = await withEnrollment();
    const { id } = await dispatcher.dispatch(
      "device.add",
      { id: UDID, platform: "ios", tags: ["public-net"] },
      admin(),
    );
    const stored = () => {
      const device = registry.snapshot.devices[0];
      return device?.physical === true ? (device.tags ?? []) : undefined;
    };
    const steps = [
      { tags: ["eu-west", "a-first"], typed: id },
      { tags: ["by-udid"], typed: UDID },
      { tags: [], typed: id },
    ];

    for (const { tags, typed } of steps) {
      const answered = await dispatcher.dispatch("device.tag", { id: typed, tags }, admin());

      expect(answered).toEqual({ id, tags });
      expect(stored()).toEqual(tags);
    }
  });

  it("refuses bad tags with BAD_REQUEST on add and tag, and device tag refuses an emulator's id, an unknown id and an agent", async () => {
    const { dispatcher, driver, registry } = await buildDispatcher({
      capabilitySources: [{ name: "stream", read: () => Promise.resolve({ state: "available" }) }],
      driverOptions: { physicalDevices: [{ ids: [UDID], model: "iPad", osVersion: "18.5" }] },
      includeEnrollment: true,
    });
    const { id } = await dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, admin());
    const spec = {
      mode: "slim",
      model: "iPhone 17 Pro",
      osVersion: "26.5",
      physical: false,
      platform: "ios",
    } as const;
    const provisioned = await driver.provision(spec);
    const emulator = await registry.registerDevice({
      driverData: provisioned.driverData,
      driverDeviceId: provisioned.deviceId,
      provisionDuration: 0,
      spec,
    });
    const nameRule =
      "a name of 1 to 32 lowercase letters, digits and hyphens that starts with a letter";
    const badTags: [string[], string][] = [
      [["Bank"], `tags.0: ${nameRule}`],
      [["1st-floor"], `tags.0: ${nameRule}`],
      [["a".repeat(33)], `tags.0: ${nameRule}`],
      [["a", "b", "c", "d", "e", "f", "g", "h", "i"], "tags: at most 8 names"],
      [["a", "a"], 'tags: each name once, "a" is listed twice'],
      [["stream"], 'tags: no module name, "stream" names an optional module'],
    ];

    for (const [tags, message] of badTags) {
      await expect(dispatcher.dispatch("device.tag", { id, tags }, admin())).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message,
      });
      await expect(
        dispatcher.dispatch("device.add", { id: UDID, platform: "ios", tags }, admin()),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message });
    }
    await expect(
      dispatcher.dispatch("device.tag", { id: emulator.id, tags: ["x"] }, admin()),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: `${emulator.id} is a virtual device; its tags come from ios.virtualTags`,
    });
    await expect(
      dispatcher.dispatch("device.tag", { id: "NOPE", tags: ["x"] }, admin()),
    ).rejects.toMatchObject({ code: "UNKNOWN_DEVICE", details: { id: "NOPE" } });
    await expect(
      dispatcher.dispatch("device.tag", { id, tags: ["x"] }, session()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("answers a refusal as DEVICE_NOT_ENROLLABLE with the ID as typed, the platform, the reason and the driver's message", async () => {
    const { dispatcher } = await withEnrollment();

    const refusal = dispatcher.dispatch("device.add", { id: "LOCKED", platform: "ios" }, admin());

    await expect(refusal).rejects.toMatchObject({
      code: "DEVICE_NOT_ENROLLABLE",
      details: { id: "LOCKED", platform: "ios", reason: "locked" },
      message: "locked: unlock it",
    });
    await expect(refusal).rejects.not.toHaveProperty("details.canonicalId");
  });

  it("carries the canonical ID of a refusal of the second read", async () => {
    const { dispatcher, driver } = await withEnrollment();
    await dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, admin());
    const original = driver.inspectPhysical.bind(driver);
    let calls = 0;
    vi.spyOn(driver, "inspectPhysical").mockImplementation(async (id) => {
      calls += 1;
      return calls === 1
        ? original(id)
        : { enrollable: false, message: "locked: unlock it", reason: "locked" };
    });

    await expect(
      dispatcher.dispatch("device.add", { id: "ALIAS", platform: "ios" }, admin()),
    ).rejects.toMatchObject({
      code: "DEVICE_NOT_ENROLLABLE",
      details: { canonicalId: UDID, id: "ALIAS", platform: "ios", reason: "locked" },
    });
  });

  it("answers a leased device as DEVICE_BUSY with its ID and reason, and an unknown one as UNKNOWN_DEVICE", async () => {
    const { dispatcher, registry } = await withEnrollment();
    const { id } = await dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, admin());
    await registry.createLease({
      deviceId: id,
      ownerId: "agent",
      requesterId: "agent",
      ttlDeadline: 61_000,
      ttlMs: 60_000,
    });

    await expect(dispatcher.dispatch("device.remove", { id: UDID }, admin())).rejects.toMatchObject(
      {
        code: "DEVICE_BUSY",
        details: { id: UDID, reason: "leased" },
        message: `${UDID} is leased: release it first`,
      },
    );
    await expect(
      dispatcher.dispatch("device.remove", { id: "NOPE" }, admin()),
    ).rejects.toMatchObject({
      code: "UNKNOWN_DEVICE",
      details: { id: "NOPE" },
      message: "NOPE is not an enrolled device",
    });
  });

  it("answers a first or second read that throws, and a second read that names another phone, as DEVICE_NOT_ENROLLABLE unreadable with the read's message, not INTERNAL", async () => {
    const rows = [
      {
        details: { id: UDID, platform: "ios", reason: "unreadable" },
        enrolFirst: false,
        message: `Reading ${UDID} failed: usbmuxd went away`,
        second: undefined,
        typed: UDID,
      },
      {
        details: { canonicalId: UDID, id: "ALIAS", platform: "ios", reason: "unreadable" },
        enrolFirst: true,
        message: "Reading ALIAS failed: usbmuxd went away",
        second: "throw",
        typed: "ALIAS",
      },
      {
        details: { canonicalId: UDID, id: "ALIAS", platform: "ios", reason: "unreadable" },
        enrolFirst: true,
        message: `${UDID} was read again as SOMEONE-ELSE`,
        second: "other-phone",
        typed: "ALIAS",
      },
    ] as const;

    for (const row of rows) {
      const { dispatcher, driver } = await withEnrollment();
      if (row.enrolFirst) {
        await expect(
          dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, admin()),
        ).resolves.toMatchObject({ driverDeviceId: UDID, reenrolled: false });
      }
      const original = driver.inspectPhysical.bind(driver);
      let calls = 0;
      vi.spyOn(driver, "inspectPhysical").mockImplementation(async (id) => {
        calls += 1;
        const failing = row.second === undefined ? 1 : 2;
        if (calls !== failing) return original(id);
        if (row.second === "other-phone") {
          const read = await original(id);
          return read.enrollable ? { ...read, driverDeviceId: "SOMEONE-ELSE" } : read;
        }
        throw new Error("usbmuxd went away");
      });

      const failure: unknown = await dispatcher
        .dispatch("device.add", { id: row.typed, platform: "ios" }, admin())
        .catch((error: unknown) => error);

      expect.soft(failure, row.message).toMatchObject({
        code: "DEVICE_NOT_ENROLLABLE",
        details: row.details,
        message: row.message,
      });
      if (!("canonicalId" in row.details)) {
        expect.soft(failure, row.message).not.toHaveProperty("details.canonicalId");
      }
    }
  });

  it("answers INTERNAL on a daemon with no enrollment", async () => {
    const without = await buildDispatcher();

    await expect(
      without.dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, admin()),
    ).rejects.toMatchObject({ code: "INTERNAL", message: "Device enrollment is unavailable" });
    await expect(
      without.dispatcher.dispatch("device.remove", { id: UDID }, admin()),
    ).rejects.toMatchObject({ code: "INTERNAL", message: "Device enrollment is unavailable" });
  });

  it("refuses an agent session with FORBIDDEN and never asks the driver", async () => {
    const { dispatcher, driver } = await withEnrollment();

    await expect(
      dispatcher.dispatch("device.add", { id: UDID, platform: "ios" }, session()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      dispatcher.dispatch("device.remove", { id: UDID }, session()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(driver.calls.filter((call) => call.operation === "inspectPhysical")).toEqual([]);
  });
});

describe("Dispatcher: device.attached", () => {
  const admin = () => session({ principal: "tok_operator", role: "admin" });
  const record = (driverDeviceId: string, state: string) => ({
    createdAt: 1,
    driverDeviceId,
    enrolledApps: [],
    id: `dev_${driverDeviceId}`,
    spec: { class: "phone", model: "iPhone", osVersion: "18.5" },
    state,
  });

  it("lists the phones plugged in that have no live record, by platform then id, and nothing when none is plugged in", async () => {
    const plugged = (...ids: string[]) => ids.map((id) => ({ ids: [id] }));
    const clock = new FakeClock(1_000);
    const iosIds = ["IOS-B", "IOS-A", "IOS-READY", "IOS-LEASED", "IOS-ABSENT", "IOS-QUARANTINED"];
    const androidIds = ["R5CT-NEW", "R5CT-WIFI", "192.168.1.5:5555"];
    const android = new FakeDriver({
      clock,
      physicalDevices: plugged(...androidIds),
      platform: "android",
    });
    const { dispatcher, driver } = await buildDispatcher({
      clock,
      driverOptions: { physicalDevices: plugged(...iosIds, "IOS-DELETED") },
      extraDrivers: [android],
      includeEnrollment: true,
      physicalDevices: [
        record("IOS-READY", "ready"),
        record("IOS-LEASED", "leased"),
        record("IOS-ABSENT", "absent"),
        record("IOS-QUARANTINED", "quarantined"),
        record("IOS-DELETED", "deleted"),
        record("192.168.1.5:5555", "ready"),
      ],
      seedState: (state) => {
        state.database
          .prepare("UPDATE devices SET hardware_serial = ? WHERE driver_device_id = ?")
          .run("R5CT-WIFI", "192.168.1.5:5555");
      },
    });
    for (const id of [...iosIds, "IOS-DELETED"]) driver.setPhysicalPresence(id, true);
    for (const id of androidIds) android.setPhysicalPresence(id, true);

    const listed = await dispatcher.dispatch("device.attached", {}, admin());

    expect(listed).toEqual({
      phones: [
        { id: "R5CT-NEW", platform: "android" },
        { id: "IOS-A", platform: "ios" },
        { id: "IOS-B", platform: "ios" },
        { id: "IOS-DELETED", platform: "ios" },
      ],
      unreadable: [],
    });

    for (const id of [...iosIds, "IOS-DELETED"]) driver.setPhysicalPresence(id, false);
    for (const id of androidIds) android.setPhysicalPresence(id, false);

    await expect(dispatcher.dispatch("device.attached", {}, admin())).resolves.toEqual({
      phones: [],
      unreadable: [],
    });
  });

  it("lists the other platform's phones when one platform's list throws, passes its limit, or has no driver", async () => {
    const attach = async (options: {
      readonly ios?: ConstructorParameters<typeof FakeDriver>[0]["latencyMs"];
      readonly failIos?: Error;
      readonly withAndroid?: boolean;
    }) => {
      const clock = new FakeClock(1_000);
      const android = new FakeDriver({
        clock,
        physicalDevices: [{ ids: ["R5CT-NEW"] }],
        platform: "android",
      });
      const { dispatcher, driver } = await buildDispatcher({
        clock,
        driverOptions: {
          physicalDevices: [{ ids: ["IOS-A"] }],
          ...(options.ios === undefined ? {} : { latencyMs: options.ios }),
        },
        ...(options.withAndroid === false ? {} : { extraDrivers: [android] }),
        includeEnrollment: true,
      });
      driver.setPhysicalPresence("IOS-A", true);
      android.setPhysicalPresence("R5CT-NEW", true);
      if (options.failIos !== undefined) driver.failOn("listAttachedPhysical", 1, options.failIos);
      return { clock, dispatcher };
    };

    for (const [thrown, message] of [
      [new Error("usbmuxd went away"), "usbmuxd went away"],
      [new Error("x".repeat(300)), "x".repeat(200)],
      [new Error(""), "the list failed with no message"],
    ] as const) {
      const failing = await attach({ failIos: thrown });
      await expect(failing.dispatcher.dispatch("device.attached", {}, admin())).resolves.toEqual({
        phones: [{ id: "R5CT-NEW", platform: "android" }],
        unreadable: [{ message, platform: "ios" }],
      });
    }

    const slow = await attach({ ios: { listAttachedPhysical: 20_000 } });
    const pending = slow.dispatcher.dispatch("device.attached", {}, admin());
    const settled = vi.fn();
    void pending.then(settled);
    await flush();
    slow.clock.advance(7_999);
    await flush();
    expect(settled).not.toHaveBeenCalled();
    slow.clock.advance(1);
    await expect(pending).resolves.toEqual({
      phones: [{ id: "R5CT-NEW", platform: "android" }],
      unreadable: [{ message: "did not answer within 8 seconds", platform: "ios" }],
    });

    const missing = await attach({ withAndroid: false });
    await expect(missing.dispatcher.dispatch("device.attached", {}, admin())).resolves.toEqual({
      phones: [{ id: "IOS-A", platform: "ios" }],
      unreadable: [],
    });
  });

  it("takes no decision lock while a list is pending, leaves no timer behind, and leaves out a phone enrolled while it waited", async () => {
    const clock = new FakeClock(1_000);
    const { dispatcher, driver } = await buildDispatcher({
      clock,
      driverOptions: {
        latencyMs: { listAttachedPhysical: 5_000 },
        physicalDevices: [{ ids: ["IOS-A"] }, { ids: ["IOS-B"] }],
      },
      includeEnrollment: true,
    });
    driver.setPhysicalPresence("IOS-A", true);
    driver.setPhysicalPresence("IOS-B", true);

    const timersBefore = clock.pendingTimerCount;
    const pending = dispatcher.dispatch("device.attached", {}, admin());
    await flush();
    const added = dispatcher.dispatch("device.add", { id: "IOS-A", platform: "ios" }, admin());
    const settled = vi.fn();
    void added.then(settled);
    await flush();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ driverDeviceId: "IOS-A" }));
    clock.advance(5_000);

    await expect(pending).resolves.toEqual({
      phones: [{ id: "IOS-B", platform: "ios" }],
      unreadable: [],
    });
    expect(clock.pendingTimerCount).toBe(timersBefore);
  });
});
