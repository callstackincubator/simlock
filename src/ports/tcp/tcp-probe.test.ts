import { createServer, type Server, type Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { NodeTcpProbe } from "./index.js";

let server: Server | undefined;
const accepted = new Set<Socket>();

async function listen(host: "127.0.0.1" | "::1" = "127.0.0.1"): Promise<number> {
  server = createServer();
  server.on("connection", (socket) => accepted.add(socket));

  return new Promise<number>((resolve) => {
    server?.listen(0, host, () => {
      const address = server?.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

async function close(): Promise<void> {
  const closing = server;
  server = undefined;
  await new Promise<void>((resolve) => {
    if (closing === undefined) {
      resolve();
      return;
    }

    // why: `close` alone only stops accepting: a connection a probe opened and then abandoned
    // keeps it pending, and the `send` tests deliberately leave one lying around.
    for (const socket of accepted) socket.destroy();
    accepted.clear();
    closing.close(() => resolve());
  });
}

afterEach(close);

describe("NodeTcpProbe", () => {
  it("reports a port something is listening on as taken", async () => {
    const port = await listen();

    await expect(new NodeTcpProbe().isListening(port)).resolves.toBe(true);
  });

  it("asks the loopback address it is given: a ::1 listener is taken on ::1 and free on 127.0.0.1", async () => {
    const port = await listen("::1");

    await expect(new NodeTcpProbe().isListening(port, undefined, "::1")).resolves.toBe(true);
    await expect(new NodeTcpProbe().isListening(port, undefined, "127.0.0.1")).resolves.toBe(false);
  });

  it("reports a port nothing answers on as free", async () => {
    const port = await listen();
    await close();

    await expect(new NodeTcpProbe().isListening(port)).resolves.toBe(false);
  });

  it.each([-1, 0.5, 70_000])(
    "reports a port nothing could listen on as free (%s)",
    async (port) => {
      // why: `createConnection` throws for these before a socket exists at all, and a probe that
      // rejects instead of answering turns a misconfigured port into a daemon that cannot
      // even report why it will not start.
      await expect(new NodeTcpProbe().isListening(port)).resolves.toBe(false);
    },
  );
});

describe("NodeTcpProbe.send", () => {
  it("delivers the payload and resolves with everything the peer said before closing", async () => {
    const received: string[] = [];
    const port = await listen();
    server?.on("connection", (socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        received.push(chunk);
        socket.end("OKAY");
      });
    });

    await expect(new NodeTcpProbe().send(port, "0012host:emulator:5587")).resolves.toBe("OKAY");
    expect(received).toEqual(["0012host:emulator:5587"]);
  });

  it("resolves empty when the peer answers nothing before the timeout", async () => {
    const port = await listen();

    // why: The one service this carries is answered by silence, so a timeout completes the call
    // rather than failing it.
    await expect(new NodeTcpProbe().send(port, "ping", 50)).resolves.toBe("");
  });

  it("delivers the payload to a listening peer when the process is held past the timeout before the connection opens (#2363)", async () => {
    const received: string[] = [];
    const port = await listen();
    const peerClosed = new Promise<void>((resolve) => {
      server?.on("connection", (socket) => {
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => received.push(chunk));
        socket.on("error", () => undefined);
        socket.on("close", () => resolve());
      });
    });

    // why: a starved host runs no callback for longer than the timeout. Held from the check
    // phase, as a daemon busy in an I/O callback is, the loop's next turn runs its timers before
    // it polls the socket that the kernel has meanwhile connected.
    const outcome = await new Promise<{ readonly reply: string } | { readonly error: string }>(
      (resolve) => {
        setImmediate(() => {
          const sending = new NodeTcpProbe().send(port, "0012host:emulator:5589", 50);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
          sending.then(
            (reply) => resolve({ reply }),
            (error: unknown) => resolve({ error: String(error) }),
          );
        });
      },
    );
    await peerClosed;

    expect({ outcome, received }).toEqual({
      outcome: { reply: "" },
      received: ["0012host:emulator:5589"],
    });
  });

  it("rejects when there was no peer to send to", async () => {
    const port = await listen();
    await close();

    // why: A refused connection must not read like a server that answered nothing: the caller
    // decides what to do about a failed registration, and cannot if both look identical.
    await expect(new NodeTcpProbe().send(port, "ping", 50)).rejects.toThrow();
  });
});
