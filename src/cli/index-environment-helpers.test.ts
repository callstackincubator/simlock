import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { IpcError, MemoryIpcTransport, type IpcConnector } from "../ports/link/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakeDaemonLauncher, resolveDaemonSocketPath } from "../ports/service/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { SimlockError } from "../contract/errors/index.js";
import { connectDaemonClient } from "./connect.js";
import { runCli } from "./index.js";
import { buildCliEnvironment } from "./environment.js";
import { readPipedStdin } from "./stdio.js";
import { parseDuration } from "./duration.js";
import { fakeClient, outputCapture, realCliEnvironmentPorts } from "./test-index.js";

// why: a part of a decomposed module: these tests drive the environment builder, the duration
// parser and the stdin reader directly, the parts that own those behaviours (ADR 0063 section 2).
describe("CLI: the daemon endpoint check", () => {
  it("buildCliEnvironment reports the daemon endpoint present only while its socket file exists", async () => {
    const filesystem = new MemoryFilesystem();
    const environment = buildCliEnvironment(realCliEnvironmentPorts(filesystem), {});
    const socketPath = resolveDaemonSocketPath("/simlock", "linux");

    expect(await environment.daemonEndpointPresent()).toBe(false);
    await filesystem.mkdirp("/simlock");
    await filesystem.writeFileAtomic(socketPath, "");
    expect(await environment.daemonEndpointPresent()).toBe(true);
    await filesystem.rm(socketPath);
    expect(await environment.daemonEndpointPresent()).toBe(false);
  });

  it("on Windows reports the named pipe present while something answers it, and not after it closes", async () => {
    const ipc = new MemoryIpcTransport();
    const environment = buildCliEnvironment(
      { ...realCliEnvironmentPorts(), ipc, hostPlatform: "win32" },
      {},
    );

    expect(await environment.daemonEndpointPresent()).toBe(false);
    const listener = await ipc.listen(
      resolveDaemonSocketPath("/simlock", "win32"),
      () => undefined,
    );
    expect(await environment.daemonEndpointPresent()).toBe(true);
    await listener.close();
    expect(await environment.daemonEndpointPresent()).toBe(false);
  });

  it("on Windows counts a pipe that does not answer in time as present, since only a refused or missing one proves it gone", async () => {
    const connector: IpcConnector = {
      connect: async () => {
        throw new IpcError("connection-timeout", "timed out", undefined);
      },
    };
    const environment = buildCliEnvironment(
      { ...realCliEnvironmentPorts(), ipc: connector, hostPlatform: "win32" },
      {},
    );

    expect(await environment.daemonEndpointPresent()).toBe(true);
  });
});

describe("CLI: a connection its command stops", () => {
  const ENDPOINT = resolveDaemonSocketPath("/simlock", "linux");
  const noCredential = async () => undefined;

  function rig(connect: IpcConnector["connect"]) {
    let connects = 0;
    const clock = new FakeClock(0);
    const launcher = new FakeDaemonLauncher();
    const ipc: IpcConnector = {
      connect: (endpoint) => {
        connects += 1;
        return connect(endpoint);
      },
    };
    const environment = buildCliEnvironment(
      { ...realCliEnvironmentPorts(), clock, ipc, launcher },
      {},
    );
    return { clock, environment, launcher, connects: () => connects, stop: new AbortController() };
  }
  const absent = () => new IpcError("endpoint-not-found", "No daemon", undefined);
  const lost = { code: "DAEMON_CONNECTION_LOST" };

  it("closes one whose daemon never answers hello, also when the stop comes before the socket or the credential is there, and launches nothing", async () => {
    for (const at of ["socket", "credential", "hello"]) {
      const memory = new MemoryIpcTransport();
      const { connects, environment, launcher, stop } = rig(async (endpoint) => {
        const connection = await memory.connect(endpoint);
        if (at === "socket") stop.abort();
        return connection;
      });
      const closed = vi.fn();
      await memory.listen(ENDPOINT, (connection) => {
        connection.onClose(closed);
        connection.onData(() => stop.abort());
      });
      const resolveCredential = async () => {
        if (at === "credential") stop.abort();
        return undefined;
      };
      await expect(
        environment.connectAdmin(resolveCredential, { signal: stop.signal }),
        at,
      ).rejects.toMatchObject(lost);
      expect(closed, at).toHaveBeenCalledOnce();
      expect([connects(), launcher.launches], at).toEqual([1, 0]);
    }
  });

  it("connects to nothing once stopped, and launches nothing when the daemon goes away as it stops", async () => {
    const early = rig(async () => Promise.reject(absent()));
    early.stop.abort();
    const { signal } = early.stop;
    for (const connect of [
      early.environment.connectAdmin,
      early.environment.connectExistingAdmin,
    ]) {
      await expect(connect(noCredential, { signal })).rejects.toMatchObject(lost);
    }
    expect([early.connects(), early.launcher.launches]).toEqual([0, 0]);

    const gone = rig(async () => {
      gone.stop.abort();
      throw absent();
    });
    await expect(
      gone.environment.connectAdmin(noCredential, { signal: gone.stop.signal }),
    ).rejects.toMatchObject(lost);
    expect([gone.connects(), gone.launcher.launches]).toEqual([1, 0]);
  });

  it("does not wait on for a daemon it launched, and calls none a failed start that it stopped waiting for in the last wait before the limit", async () => {
    for (const waitMs of [50, 20_000]) {
      const { clock, connects, environment, launcher, stop } = rig(async () => {
        throw absent();
      });
      const connecting = environment.connectAdmin(noCredential, { signal: stop.signal });
      const ended = expect(connecting, String(waitMs)).rejects.toMatchObject(lost);
      await vi.waitFor(() => expect(clock.pendingTimerCount).toBe(1));
      const before = connects();
      stop.abort();
      clock.advance(waitMs);
      await ended;
      expect([connects(), launcher.launches]).toEqual([before, 1]);
    }
  });

  it("does not try again as an agent when the stop meets a refused credential", async () => {
    const stop = new AbortController();
    const connectAdmin = vi.fn(async (resolveCredential: () => Promise<string | undefined>) => {
      await resolveCredential();
      stop.abort();
      throw new SimlockError("ADMIN_AUTHENTICATION_FAILED", "protocol", "Refused", {});
    });
    const environment = { ...buildCliEnvironment(realCliEnvironmentPorts(), {}), connectAdmin };
    await expect(
      connectDaemonClient(environment, "secret", { signal: stop.signal }),
    ).rejects.toMatchObject({ code: "ADMIN_AUTHENTICATION_FAILED" });
    expect(connectAdmin).toHaveBeenCalledOnce();
  });
});

describe("CLI: requester id from the agent session", () => {
  const sessionEnv = { CLAUDE_CODE_SESSION_ID: "abc" };

  it("buildCliEnvironment falls back to the pid when no agent id or session id is set", () => {
    expect(buildCliEnvironment(realCliEnvironmentPorts(), {}).requesterId).toBe(
      String(process.pid),
    );
  });

  it("simlock lease --agent-id overrides a session-derived id", async () => {
    const requested: string[] = [];
    const client = fakeClient({
      requestLease: (input, _options) => {
        requested.push(input.requesterId ?? "<none>");
        return fakeClient().requestLease(input);
      },
    });
    const output = outputCapture();
    const environment = {
      ...buildCliEnvironment(realCliEnvironmentPorts(), sessionEnv),
      connectAdmin: async () => client,
      stderr: { write: (value: string) => (output.stderr += value) },
      stdout: { write: (value: string) => (output.stdout += value) },
    };

    await expect(
      runCli(["lease", "--platform", "ios", "--device", "iPhone 17 Pro", "--detach"], environment),
    ).resolves.toBe(0);
    await expect(
      runCli(
        [
          "lease",
          "--platform",
          "ios",
          "--device",
          "iPhone 17 Pro",
          "--detach",
          "--agent-id",
          "explicit-agent",
        ],
        environment,
      ),
    ).resolves.toBe(0);

    expect(requested).toEqual(["claude-code:abc", "explicit-agent"]);
  });
});

describe("CLI: pure helpers", () => {
  it("parseDuration parses units and rejects garbage", () => {
    expect(parseDuration("500")).toBe(500);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("2s")).toBe(2_000);
    expect(parseDuration("3m")).toBe(180_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(() => parseDuration("banana")).toThrow("Invalid duration");
  });

  it("parseDuration accepts the d unit and rejects an unknown one", () => {
    expect(parseDuration("2d")).toBe(2 * 24 * 60 * 60 * 1000);
    expect(() => parseDuration("2w")).toThrow("Invalid duration");
  });
});

describe("readPipedStdin", () => {
  function fakeStdin(chunks: readonly string[], isTTY: boolean): typeof process.stdin {
    const stream = Readable.from(chunks);
    return Object.assign(stream, { isTTY }) as unknown as typeof process.stdin;
  }

  it("reads a terminal stdin to its end, joining its chunks", async () => {
    const stdin = fakeStdin(["typed ", "text\n"], true);
    const stdinGetter = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin);

    try {
      await expect(readPipedStdin()).resolves.toBe("typed text\n");
    } finally {
      stdinGetter.mockRestore();
    }
  });

  it("reads a piped stdin to EOF, concatenating every chunk in order", async () => {
    const stdin = fakeStdin(["piped ", "pay", "load\n"], false);
    const stdinGetter = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin);

    try {
      await expect(readPipedStdin()).resolves.toBe("piped payload\n");
    } finally {
      stdinGetter.mockRestore();
    }
  });

  it("returns an empty string for a piped stdin that carries nothing", async () => {
    const stdin = fakeStdin([], false);
    const stdinGetter = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin);

    try {
      await expect(readPipedStdin()).resolves.toBe("");
    } finally {
      stdinGetter.mockRestore();
    }
  });
});
