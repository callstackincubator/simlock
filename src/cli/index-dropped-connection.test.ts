import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION_RANGE } from "../contract/protocol/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { runCli } from "./index.js";
import { outputCapture, realCliEnvironmentPorts } from "./test-index.js";

describe("CLI: a command that asks the running daemon, when the daemon drops the connection (#2579)", () => {
  /** why: the real CLI environment, so the connect, the `hello` and the call go over the real wire; only the socket's far end is staged, and the clock never moves. */
  const dropping = async (argv: readonly string[], dropAt: "hello" | "call") => {
    const ipc = new MemoryIpcTransport();
    const frames: string[] = [];
    await ipc.listen(resolveDaemonSocketPath("/simlock", "linux"), (connection) => {
      connection.onData((chunk) => {
        for (const line of chunk.split("\n").filter((text) => text.trim() !== "")) {
          const frame = JSON.parse(line) as { id: number; type: string };
          frames.push(frame.type);
          if (frame.type !== "hello" || dropAt === "hello") {
            void connection.close();
            return;
          }
          const reply = {
            id: frame.id,
            ok: true,
            payload: {
              protocolVersion: PROTOCOL_VERSION_RANGE.max,
              daemonProtocolRange: PROTOCOL_VERSION_RANGE,
              version: "0.0.0-test",
              role: "admin",
              principal: "test-requester",
            },
          };
          void connection.write(`${JSON.stringify(reply)}\n`);
        }
      });
    });
    const clock = new FakeClock(0);
    const written: unknown[] = [];
    // why: a token in the environment, so no read of the token file waits on the fake clock.
    const output = outputCapture(
      { ...realCliEnvironmentPorts(), clock, ipc },
      { SIMLOCK_ADMIN_TOKEN: "probe" },
    );
    const exitCode = await runCli(
      argv,
      output.environmentWith({
        writeConfigFile: async (contents) => {
          written.push(contents);
        },
      }),
    );
    return {
      frames,
      exitCode,
      stdout: output.stdout,
      error: JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "{}").error,
      written,
    };
  };

  it("daemon restart and config set report a connection the daemon dropped at hello or during the call as closed, not as 30 s without an answer, and keep what may still have happened only when the call was sent", async () => {
    const closed = "Daemon connection closed";
    const restart = ["daemon", "restart"];
    const set = ["config", "set", "log.level", "debug"];
    const rows = [
      { argv: restart, dropAt: "hello" },
      { argv: [...restart, "--json"], dropAt: "hello" },
      { argv: restart, dropAt: "call" },
      { argv: [...restart, "--json"], dropAt: "call" },
      { argv: set, dropAt: "hello" },
      { argv: set, dropAt: "call" },
    ] as const;
    const seen = [];
    for (const { argv, dropAt } of rows) {
      seen.push({ command: argv.join(" "), dropAt, ...(await dropping(argv, dropAt)) });
    }
    const lost = (message: string) => ({ code: "DAEMON_CONNECTION_LOST", message });
    const failed = { exitCode: 1, stdout: "", written: [] };
    expect(seen).toEqual([
      {
        command: "daemon restart",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "daemon restart --json",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "daemon restart",
        dropAt: "call",
        frames: ["hello", "daemon.restart"],
        error: lost("The daemon closed the connection. It may still restart."),
        ...failed,
      },
      {
        command: "daemon restart --json",
        dropAt: "call",
        frames: ["hello", "daemon.restart"],
        error: lost("The daemon closed the connection. It may still restart."),
        ...failed,
      },
      {
        command: "config set log.level debug",
        dropAt: "hello",
        frames: ["hello"],
        error: lost(closed),
        ...failed,
      },
      {
        command: "config set log.level debug",
        dropAt: "call",
        frames: ["hello", "settings.set"],
        error: lost(
          "The daemon closed the connection. The change may still be made: read it with simlock config get log.level, or run the command again.",
        ),
        ...failed,
      },
    ]);
  });
});
