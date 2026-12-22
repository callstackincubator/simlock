import { describe, expect, it } from "vitest";

import { MemoryLeaseSocket } from "../ports/link/index.js";
import { agentAuth, buildHarness, operatorAuth, settle } from "./test-app.js";
import { makeDevice, makeLease, waitForDispatch } from "./test-fakes.js";

function leased(overrides: Parameters<typeof buildHarness>[0] = {}) {
  const harness = buildHarness(overrides);
  harness.registry.devices = [makeDevice({ id: "dev_1" })];
  harness.registry.leases = [makeLease({ deviceId: "dev_1", id: "lse_1", ownerId: "tok_agent" })];
  return harness;
}

describe("a revoked token's connections", () => {
  it("ends an exec and an install stream whose client reads nothing, and lets the command go on instead of holding it at its unread output", async () => {
    const { app, dispatcher, tokenConnections } = leased();
    const post = (path: string, headers: Record<string, string>, body: unknown) =>
      Promise.resolve(
        app.request(path, {
          body: JSON.stringify(body),
          headers: { ...headers, "content-type": "application/json" },
          method: "POST",
        }),
      );
    const executing = post("/v1/leases/lse_1/exec", agentAuth, { args: ["list"], tool: "simctl" });
    const exec = await waitForDispatch(dispatcher, "device.exec");
    exec.session.onStarted?.();
    const execAnswer = await executing;
    const installing = post("/v1/components/install", operatorAuth, {
      platform: "android",
      version: "35",
    });
    const install = await waitForDispatch(dispatcher, "component.install");
    install.session.onStarted?.();
    const installAnswer = await installing;

    let written = 0;
    const writes = Array.from({ length: 5 }, () =>
      Promise.resolve(exec.session.onOutput?.("stdout", "line\n")).then(() => {
        written += 1;
      }),
    );
    await settle();
    expect(written).toBeLessThan(writes.length);

    tokenConnections.closeForToken("tok_agent");
    tokenConnections.closeForToken("tok_operator");
    // why: nothing reads the body before this, since a read would let the held writes through by itself.
    await settle();
    expect(written).toBe(writes.length);

    const [output, progress] = await Promise.all([execAnswer.text(), installAnswer.text()]);
    expect(output).not.toContain("event: exit");
    expect(progress).not.toContain("event: result");
    await expect(
      Promise.resolve(exec.session.onOutput?.("stdout", "after\n")),
    ).resolves.toBeUndefined();
  });

  it("closes a lease socket whose token was revoked while the module was still opening it, after the module has taken it", async () => {
    let opened!: () => void;
    const opening = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let released = false;
    const { app, tokenConnections } = leased({
      leaseRoutes: [
        {
          handle: () => Promise.resolve(new Response(null)),
          name: "input",
          socket: {
            open: async () => {
              asked();
              await opening;
              return (socket) =>
                socket.onClose(() => {
                  released = true;
                });
            },
          },
        },
      ],
    });
    const outcome = app.leaseSocket(
      new Request("http://simlock/v1/leases/lse_1/input", { headers: agentAuth }),
    );
    await reached;
    tokenConnections.closeForToken("tok_agent");
    opened();

    const accepted = await outcome;
    if (!("accept" in accepted)) throw new Error("the socket was refused");
    const socket = new MemoryLeaseSocket();
    accepted.accept(socket);

    expect(socket.closed).toEqual({ code: 4003, reason: "token revoked" });
    expect(released).toBe(true);
  });
});
