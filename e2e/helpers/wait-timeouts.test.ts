import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";

import { advanceUntil } from "../../src/test-support/advance-until.js";
import { waitForAgentDevice } from "./agent-device.js";
import { withDaemon, type SharedTestEnv, type TestEnv } from "./env.js";
import { withHttpDaemon } from "./http-daemon.js";
import { openInputSocket } from "./input-socket.js";
import { waitForDeviceState, waitForLeaseCount } from "./status.js";
import { runSdkTool } from "./test-android-sdk.js";

const messageOf = (wait: Promise<unknown>): Promise<string> =>
  wait.then(
    () => "did not time out",
    (error: Error) => error.message,
  );

// why: only `Date` is faked, so sockets, child processes and the poll interval stay real and a
// helper's own 30 or 60 s limit passes at once; a limit is checked only after a read has ended.
function fakeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const passTime = (milliseconds: number): void => {
  vi.setSystemTime(Date.now() + milliseconds);
};

async function messageOnceTimeIsUp(wait: Promise<unknown>): Promise<string> {
  const message = messageOf(wait);
  await advanceUntil({ advance: passTime, now: () => Date.now() }, message, {
    stepMs: 30_000,
    // why: the real work before the limit (a daemon's start) has no bound in fake time; the test's own timeout ends a hang.
    withinMs: Number.POSITIVE_INFINITY,
  });
  return message;
}

/** why: the wait's limit passes during the last of `reads`, so an earlier one is proved not to be what the message names. */
function envListing(reads: readonly unknown[][]): TestEnv {
  const left = [...reads];
  return {
    cli: async () => {
      const json = left.shift();
      if (left.length === 0) passTime(30_000);
      return { code: 0, json };
    },
  } as unknown as TestEnv;
}

async function listening(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "wait-timeouts-"));
  onTestFinished(() => {
    rmSync(directory, { force: true, recursive: true });
  });
  return directory;
}

// why: test helpers no command or route reaches; the message of a wait that ran out is all a failed run shows of them.
describe("a wait helper's timeout message", () => {
  it("waitForNotification names the progress and logging notifications that arrived and the server's stderr", async () => {
    const preload = join(temporaryDirectory(), "warns.cjs");
    writeFileSync(preload, 'process.stderr.write("first warning\\nsecond warning\\n");');
    const env = await withDaemon();
    await env.driverScript.set({
      ios: { availableOsVersions: ["18.4"], knownModels: ["iPhone 16"] },
    });
    const mcp = await env.mcpClient({
      env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
    });
    const granted = await mcp.client.callTool({
      _meta: { progressToken: "wait-token" },
      arguments: { model: "iPhone 16", osVersion: "18.4", platform: "ios" },
      name: "lease_simulator",
    });
    const { lease } = granted.structuredContent as { lease: { id: string } };
    expect((await env.cli(["release", "--all", "--yes"])).code).toBe(0);
    await mcp.waitForNotification(({ kind }) => (kind === "logging" ? true : undefined));

    const message = await messageOf(mcp.waitForNotification(() => undefined, 1));

    const shape =
      /^Timed out after 1ms waiting for a matching MCP notification; received: (\[.*\]); stderr: first warning\nsecond warning$/;
    expect(message).toMatch(shape);
    const progress = (step: string) => ({
      kind: "progress",
      params: expect.objectContaining({
        message: expect.stringContaining(step),
        progressToken: "wait-token",
      }),
    });
    expect(JSON.parse(shape.exec(message)?.[1] ?? "")).toEqual(
      expect.arrayContaining([
        progress("Provisioning device"),
        progress("Booting device"),
        {
          kind: "logging",
          params: expect.objectContaining({
            data: expect.objectContaining({ leaseId: lease.id, reason: "killed" }),
            level: "warning",
          }),
        },
      ]),
    );
  });

  it("waitForTag names the tag and the body of every message that arrived", async () => {
    const server = createServer();
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => {
      socket.send(Buffer.from('\u0001{"admitted":true}'));
      socket.send(Buffer.from("\u0002"));
    });
    const socket = await openInputSocket(await listening(server), "lease-1", "token");
    onTestFinished(() => {
      socket.close();
      sockets.close();
      server.close();
    });
    await expect.poll(() => socket.messages.length, { timeout: 30_000 }).toBe(2);
    fakeDate();

    expect(await messageOnceTimeIsUp(socket.waitForTag(0x82))).toBe(
      'waitFor timed out after 30000ms (input message 0x82, received [0x1 {"admitted":true}, 0x2])',
    );
  });

  it("waitForDeviceState names every device and its state as last read", async () => {
    fakeDate();
    const env = envListing([
      [{ driverDeviceId: "UDID-A", id: "device-1", state: "leased" }],
      [
        { driverDeviceId: "UDID-A", id: "device-1", state: "resetting" },
        { driverDeviceId: "UDID-B", id: "device-2", state: "deleted" },
      ],
    ]);

    expect(await messageOf(waitForDeviceState(env, "UDID-A", "deleted"))).toBe(
      "waitFor timed out after 30000ms (device UDID-A reaches state deleted, last saw [UDID-A resetting, UDID-B deleted])",
    );
  });

  it("waitForLeaseCount names every lease and its requester as last read", async () => {
    fakeDate();
    const env = envListing([
      [{ id: "lease-1", requesterId: "agent-a" }],
      [
        { id: "lease-2", requesterId: "agent-b" },
        { id: "lease-3", requesterId: "agent-c" },
      ],
    ]);

    expect(await messageOf(waitForLeaseCount(env, 0))).toBe(
      "waitFor timed out after 30000ms (lease count reaches 0, last saw [lease-2 of agent-b, lease-3 of agent-c])",
    );
  });

  it("withHttpDaemon names the port and ends with the daemon's log", async () => {
    fakeDate();
    const message = await messageOnceTimeIsUp(
      withHttpDaemon(() => ({ configOverrides: { http: { enabled: false } } })),
    );

    expect(message).toMatch(
      /^waitFor timed out after 30000ms \(the daemon's HTTP listener on port \d+; daemon log: .*"Claimed daemon socket".*\)$/s,
    );
  });

  it.each(['{"ok":false}', "<html>starting</html>"])(
    "waitForAgentDevice names a 200 reply that is not ok: %s",
    async (body) => {
      const server = createServer((_request, response) => response.end(body));
      const httpPort = await listening(server);
      onTestFinished(() => {
        server.close();
      });
      fakeDate();

      expect(
        await messageOnceTimeIsUp(waitForAgentDevice({ httpPort } as SharedTestEnv, "t")),
      ).toBe(
        `waitFor timed out after 60000ms (the agent-device daemon answers /health (last reply: HTTP 200: ${body}))`,
      );
    },
  );

  it("runSdkTool names the limit and what the tool had printed to stdout and to stderr", async () => {
    const printed = join(temporaryDirectory(), "printed");
    // why: it exits on its own after 30 s, so a test that fails early leaves nothing running.
    const tool = `const fs = require("node:fs");
      fs.writeSync(1, "List of devices attached\\n");
      fs.writeSync(2, "daemon not running\\n");
      fs.writeFileSync(${JSON.stringify(printed)}, "");
      setTimeout(() => {}, 30_000);`;
    // why: the tool is real and only its limit is on a fake clock, so a loaded host that starts it late cannot make the limit come before the output.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const outcome = messageOf(runSdkTool(process.execPath, ["-e", tool], { timeout: 60_000 }));
    const nextLoopTurn = () => new Promise((resolve) => setImmediate(resolve));
    while (!existsSync(printed)) await nextLoopTurn();
    // why: both writes are in the pipes by now, but a turn that starts mid-iteration can end before that iteration's poll phase reads them; the turn after it always begins with a poll phase, so two turns read both pipes however late this ran.
    await nextLoopTurn();
    await nextLoopTurn();
    vi.advanceTimersByTime(60_000);

    expect(await outcome).toBe(
      `${process.execPath} -e ${tool} timed out after 60000ms; stdout: List of devices attached; stderr: daemon not running`,
    );
  });
});
