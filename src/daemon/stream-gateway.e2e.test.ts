import { hostFakes } from "../test-support/host-fakes.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { startOnFreePort } from "../test-support/loopback-port.js";
import {
  encodeScreenFrame,
  encodeScreenMeta,
  SCREEN_FRAME_TAG,
  type ScreenCapture,
} from "../driver-api/io/screen/index.js";
import { FakeInputFactory } from "../driver-api/io/input/testing.js";
import { FakeDeviceTcp } from "../driver-api/io/tcp/testing.js";
import { FakeDriver } from "../driver-api/testing.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { SystemClock } from "../ports/clock/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import { startDaemon } from "./main.js";
import type { DaemonServer } from "./server.js";

const admin: DispatchSession = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "test-operator",
  role: "admin",
};

const agent: DispatchSession = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "agent-1",
  role: "agent",
};

const REVOKED = { code: 4003, reason: "token revoked" };
const WAIT = { timeout: 10_000 };
const KEYFRAME = Buffer.from(
  encodeScreenFrame(SCREEN_FRAME_TAG.keyframe, new Uint8Array([0, 0, 0, 1, 7])),
);

// why: a screen that paints a meta frame and a key frame, then keeps the stream open until it is
// closed, which is what a real capture does; `closes` is the test's witness that a stop reached it.
function paintingScreen(): { readonly capture: ScreenCapture; readonly closes: () => number } {
  let closes = 0;
  return {
    capture: {
      open: async () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start: (given) => {
            controller = given;
            given.enqueue(encodeScreenMeta({ codec: "h264", fps: 30, height: 64, width: 32 }));
            given.enqueue(KEYFRAME);
          },
        });
        return {
          body,
          close: async () => {
            closes += 1;
            try {
              controller.close();
            } catch {
              // why: a body its reader already cancelled is closed; the stop still counts.
            }
          },
        };
      },
      unavailable: async () => undefined,
    },
    closes: () => closes,
  };
}

describe("a screen stream through a gateway", () => {
  const daemons: DaemonServer[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop("test")));
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function fleet(workerStreams: boolean) {
    const gatewayDirectory = await mkdtemp(join(tmpdir(), "simlock-e2e-stream-gateway-"));
    directories.push(gatewayDirectory);
    const { port, started: gateway } = await startOnFreePort(async (port) =>
      startDaemon({
        ...hostFakes(),
        configOverrides: {
          http: { enabled: true, host: "127.0.0.1", port },
          capabilities: { stream: { enabled: true } },
        },
        role: "gateway",
        dataDirectory: gatewayDirectory,
        filesystem: new MemoryFilesystem(),
        logger: new NoopLogger(),
        version: "1.0.0-e2e",
      }),
    );
    daemons.push(gateway);
    const token = (await gateway.dispatch("token.create", { label: "w", role: "worker" }, admin))
      .secret;
    const operator = (
      await gateway.dispatch("token.create", { label: "op", role: "operator" }, admin)
    ).secret;
    const workerDirectory = await mkdtemp(join(tmpdir(), "simlock-e2e-stream-worker-"));
    directories.push(workerDirectory);
    const screen = paintingScreen();
    const worker = await startDaemon({
      ...hostFakes(),
      configOverrides: {
        gateway: { label: "w", token, url: `ws://127.0.0.1:${String(port)}` },
        capabilities: { stream: { enabled: workerStreams } },
      },
      dataDirectory: workerDirectory,
      drivers: [
        new FakeDriver({
          availableOsVersions: ["18.0"],
          clock: new SystemClock(),
          knownModels: ["Pixel-A"],
          platform: "android",
          screenCapture: screen.capture,
        }),
      ],
      filesystem: new MemoryFilesystem(),
      logger: new NoopLogger(),
      deviceDataTables: fakeDeviceDataTables,
      version: "1.0.0-e2e",
    });
    daemons.push(worker);
    await vi.waitFor(
      async () => {
        const { workers } = await gateway.dispatch("worker.list", {}, admin);
        expect(workers[0]?.catalog?.length).toBeGreaterThan(0);
      },
      { timeout: 10_000 },
    );
    const holder = await gateway.dispatch(
      "token.create",
      { label: "holder", role: "agent" },
      admin,
    );
    const other = await gateway.dispatch("token.create", { label: "other", role: "agent" }, admin);
    const viewer = await gateway.dispatch("token.create", { label: "view", role: "viewer" }, admin);
    const owner: DispatchSession = { ...agent, principal: holder.token.id };
    const granted = await gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", platform: "android" },
      owner,
    );
    const leaseId = (granted as { lease: { id: string } }).lease.id;
    const deviceId = (granted as { lease: { deviceId: string } }).lease.deviceId;
    await vi.waitFor(() => gateway.dispatch("lease.get", { leaseId }, owner), { timeout: 10_000 });
    const { workers } = await gateway.dispatch("worker.list", {}, admin);
    const workerId = workers[0]?.id ?? "";
    const stream = (signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${String(port)}/v1/stream/workers/${workerId}/devices/${deviceId}`, {
        headers: { authorization: `Bearer ${operator}` },
        ...(signal === undefined ? {} : { signal }),
      });
    const leaseStream = (token: string, id = leaseId) =>
      fetch(`http://127.0.0.1:${String(port)}/v1/leases/${id}/stream`, {
        headers: { authorization: `Bearer ${token}` },
      });
    return {
      gateway,
      holder: holder.secret,
      leaseId,
      leaseStream,
      other: other.secret,
      owner,
      screen,
      stream,
      viewer: viewer.secret,
      worker,
    };
  }

  it(
    "relays the worker's picture, and the lease ending on the gateway stops the capture on the worker",
    { timeout: 30_000 },
    async () => {
      const { gateway, leaseId, owner, screen, stream } = await fleet(true);
      const response = await stream();
      expect(response.status).toBe(200);
      expect(response.headers.get("simlock-stream-codec")).toBe("h264");
      expect(response.headers.get("simlock-stream-width")).toBe("32");
      const reader = response.body?.getReader();
      if (reader === undefined) throw new Error("no body");
      const first = await reader.read();
      expect(first.value?.[4]).toBe(SCREEN_FRAME_TAG.meta);

      await gateway.dispatch("lease.release", { leaseId }, owner);
      await vi.waitFor(() => expect(screen.closes()).toBe(1), { timeout: 10_000 });
      await vi.waitFor(
        async () => {
          const step = await reader.read().catch(() => ({ done: true }));
          expect(step.done).toBe(true);
        },
        { timeout: 10_000 },
      );
    },
  );

  it(
    "a viewer leaving the gateway stops the capture on the worker",
    { timeout: 30_000 },
    async () => {
      const { screen, stream } = await fleet(true);
      const viewer = new AbortController();
      const response = await stream(viewer.signal);
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      if (reader === undefined) throw new Error("no body");
      await reader.read();
      viewer.abort();
      await vi.waitFor(() => expect(screen.closes()).toBe(1), { timeout: 10_000 });
    },
  );

  it(
    "answers 503 STREAM_UNAVAILABLE naming the worker when that worker does not stream",
    { timeout: 30_000 },
    async () => {
      const { stream } = await fleet(false);
      const response = await stream();
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("STREAM_UNAVAILABLE");
      expect(body.error.message).toMatch(/^Worker /u);
    },
  );

  it(
    "a caller GETs /v1/leases/{id}/stream on a gateway and gets the lease's worker's picture or a refusal",
    { timeout: 30_000 },
    async () => {
      const { holder, leaseStream, other, viewer, worker } = await fleet(true);
      for (const token of [holder, viewer]) {
        const response = await leaseStream(token);
        expect(response.status).toBe(200);
        expect(response.headers.get("simlock-stream-codec")).toBe("h264");
        const reader = response.body?.getReader();
        if (reader === undefined) throw new Error("no body");
        const first = await reader.read();
        expect(first.value?.[4]).toBe(SCREEN_FRAME_TAG.meta);
        await reader.cancel();
      }

      const another = await leaseStream(other);
      expect(another.status).toBe(404);
      expect(((await another.json()) as { error: { code: string } }).error.code).toBe(
        "UNKNOWN_LEASE",
      );

      await worker.stop("test");
      const unreachable = await leaseStream(holder);
      expect(unreachable.status).toBe(503);
      expect(((await unreachable.json()) as { error: { code: string } }).error.code).toBe(
        "WORKER_UNREACHABLE",
      );

      const silent = await fleet(false);
      const refused = await silent.leaseStream(silent.holder);
      expect(refused.status).toBe(503);
      const body = (await refused.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("STREAM_UNAVAILABLE");
      expect(body.error.message).toMatch(/^Worker /u);
    },
  );
});

describe("a lease stream on a standalone worker", () => {
  const daemons: DaemonServer[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop("test")));
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function standalone(streamEnabled: boolean) {
    const directory = await mkdtemp(join(tmpdir(), "simlock-e2e-stream-lease-"));
    directories.push(directory);
    const { port, started: worker } = await startOnFreePort(async (port) =>
      startDaemon({
        ...hostFakes(),
        configOverrides: {
          capabilities: { stream: { enabled: streamEnabled } },
          http: { enabled: true, host: "127.0.0.1", port },
        },
        dataDirectory: directory,
        deviceDataTables: fakeDeviceDataTables,
        drivers: [
          new FakeDriver({
            availableOsVersions: ["18.0"],
            clock: new SystemClock(),
            knownModels: ["Pixel-A"],
            platform: "android",
            screenCapture: paintingScreen().capture,
          }),
        ],
        filesystem: new MemoryFilesystem(),
        logger: new NoopLogger(),
        version: "1.0.0-e2e",
      }),
    );
    daemons.push(worker);
    const holder = await worker.dispatch("token.create", { label: "holder", role: "agent" }, admin);
    const other = await worker.dispatch("token.create", { label: "other", role: "agent" }, admin);
    const viewer = await worker.dispatch("token.create", { label: "view", role: "viewer" }, admin);
    const operator = await worker.dispatch(
      "token.create",
      { label: "op", role: "operator" },
      admin,
    );
    const granted = await worker.dispatch(
      "lease.request",
      { model: "Pixel-A", platform: "android" },
      { ...agent, principal: holder.token.id },
    );
    const leaseId = (granted as { lease: { id: string } }).lease.id;
    const leaseStream = (token: string, id = leaseId) =>
      fetch(`http://127.0.0.1:${String(port)}/v1/leases/${id}/stream`, {
        headers: { authorization: `Bearer ${token}` },
      });
    return {
      holder: holder.secret,
      leaseStream,
      operator: operator.secret,
      other: other.secret,
      viewer: viewer.secret,
    };
  }

  it(
    "a caller GETs /v1/leases/{id}/stream on a standalone worker and gets the picture or a refusal",
    { timeout: 30_000 },
    async () => {
      const { holder, leaseStream, operator, other, viewer } = await standalone(true);
      for (const token of [holder, operator, viewer]) {
        const response = await leaseStream(token);
        expect(response.status).toBe(200);
        expect(response.headers.get("simlock-stream-codec")).toBe("h264");
        await response.body?.cancel();
      }
      for (const [token, id, message] of [
        [other, undefined, "another's lease"],
        [holder, "lse_unknown", "an unknown lease"],
      ] as const) {
        const response = await leaseStream(token, id);
        expect(response.status, message).toBe(404);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code, message).toBe("UNKNOWN_LEASE");
      }

      const off = await standalone(false);
      const unrouted = await off.leaseStream(off.holder);
      expect(unrouted.status).toBe(404);
      expect(await unrouted.text()).toBe("404 Not Found");
    },
  );
});

interface OpenStream {
  readonly ended: () => boolean;
  readonly bytes: () => Buffer;
}

interface OpenSocket {
  readonly closed: () => { readonly code: number; readonly reason: string } | undefined;
  readonly messages: Buffer[];
  readonly socket: WebSocket;
}

describe("the connections a revoked token opened", () => {
  const daemons: DaemonServer[] = [];
  const directories: string[] = [];
  const sockets: WebSocket[] = [];
  const reads: AbortController[] = [];

  afterEach(async () => {
    for (const read of reads.splice(0)) read.abort();
    for (const socket of sockets.splice(0)) socket.terminate();
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop("test")));
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function common(name: string) {
    const directory = await mkdtemp(join(tmpdir(), `simlock-e2e-revoke-${name}-`));
    directories.push(directory);
    return {
      ...hostFakes(),
      dataDirectory: directory,
      filesystem: new MemoryFilesystem(),
      logger: new NoopLogger(),
      version: "1.0.0-e2e",
    };
  }

  const capabilities = {
    input: { enabled: true },
    stream: { enabled: true },
    tunnel: { enabled: true },
  };

  async function farm(role: "worker" | "gateway") {
    const screen = paintingScreen();
    const input = new FakeInputFactory({ height: 64, orientation: "portrait", width: 32 });
    const worker = {
      // why: one device at a time, so a second request stays queued and its event stream open.
      capacity: { config: { maxRunning: 1 }, strategy: "fixed" as const },
      capabilities,
    };
    const devices = {
      deviceDataTables: fakeDeviceDataTables,
      drivers: [
        new FakeDriver({
          availableOsVersions: ["18.0"],
          clock: new SystemClock(),
          deviceTcp: new FakeDeviceTcp(),
          input,
          knownModels: ["Pixel-A"],
          platform: "android",
          screenCapture: screen.capture,
        }),
      ],
    };
    const { port, started: daemon } = await startOnFreePort(async (port) => {
      const http = { enabled: true, host: "127.0.0.1", port };
      return role === "gateway"
        ? startDaemon({
            ...(await common("gateway")),
            configOverrides: { capabilities, http },
            role: "gateway",
          })
        : startDaemon({
            ...(await common("worker")),
            ...devices,
            configOverrides: { ...worker, http },
          });
    });
    daemons.push(daemon);
    const make = (label: string, tokenRole: "agent" | "operator" | "viewer" | "worker") =>
      daemon.dispatch("token.create", { label, role: tokenRole }, admin);
    if (role === "gateway") {
      const { secret } = await make("w", "worker");
      daemons.push(
        await startDaemon({
          ...(await common("joined")),
          ...devices,
          configOverrides: {
            ...worker,
            gateway: { label: "w", token: secret, url: `ws://127.0.0.1:${String(port)}` },
          },
        }),
      );
      await vi.waitFor(async () => {
        const { workers } = await daemon.dispatch("worker.list", {}, admin);
        expect(workers[0]?.catalog?.length).toBeGreaterThan(0);
      }, WAIT);
    }

    const holder = await make("holder", "agent");
    const owner: DispatchSession = { ...admin, principal: holder.token.id, role: "agent" };
    const granted = await daemon.dispatch(
      "lease.request",
      { model: "Pixel-A", platform: "android" },
      owner,
    );
    const leaseId = (granted as { lease: { id: string } }).lease.id;
    await vi.waitFor(() => daemon.dispatch("lease.get", { leaseId }, owner), WAIT);

    const headers = (secret: string) => ({ authorization: `Bearer ${secret}` });
    const stream = async (path: string, secret: string): Promise<OpenStream> => {
      const read = new AbortController();
      reads.push(read);
      const response = await fetch(`http://127.0.0.1:${String(port)}/v1${path}`, {
        headers: headers(secret),
        signal: read.signal,
      });
      expect(response.status, path).toBe(200);
      const chunks: Uint8Array[] = [];
      let ended = false;
      void (async () => {
        for await (const chunk of response.body ?? []) chunks.push(chunk as Uint8Array);
        // why: only a body the daemon ended reaches this line; one that broke throws.
        ended = true;
      })().catch(() => undefined);
      await vi.waitFor(() => expect(chunks.length, path).toBeGreaterThan(0), WAIT);
      return { bytes: () => Buffer.concat(chunks), ended: () => ended };
    };
    const socket = async (kind: "input" | "tunnel", secret: string): Promise<OpenSocket> => {
      const client = new WebSocket(`ws://127.0.0.1:${String(port)}/v1/leases/${leaseId}/${kind}`, {
        headers: headers(secret),
      });
      sockets.push(client);
      let closed: { code: number; reason: string } | undefined;
      const messages: Buffer[] = [];
      client.on("message", (data) => messages.push(data as Buffer));
      client.on("close", (code, reason) => {
        closed = { code, reason: reason.toString("utf8") };
      });
      await new Promise<void>((resolve, reject) => {
        client.once("open", () => resolve());
        client.once("error", reject);
      });
      if (kind === "tunnel") {
        const hello = JSON.stringify({ tunnels: [{ devicePort: 5173, kind: "reverse" }] });
        client.send(Buffer.concat([Buffer.from([0x01, 0, 0, 0, 0]), Buffer.from(hello)]));
      }
      await vi.waitFor(() => expect(messages.length, kind).toBeGreaterThan(0), WAIT);
      return { closed: () => closed, messages, socket: client };
    };
    const queue = async (secret: string): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/v1/lease-requests`, {
        body: JSON.stringify({ device: "Pixel-A", platform: "android" }),
        headers: { ...headers(secret), "content-type": "application/json" },
        method: "POST",
      });
      const body = (await response.json()) as { request: { id: string } };
      expect(response.status, JSON.stringify(body)).toBe(201);
      return body.request.id;
    };
    const revoke = (id: string) => daemon.dispatch("token.revoke", { id }, admin);
    return { daemon, holder, input, leaseId, make, owner, queue, revoke, screen, socket, stream };
  }

  it.each(["worker", "gateway"] as const)(
    "on a %s, revoking a token ends its event, lease, request and screen streams and closes its input and tunnel sockets with 4003, a handover's of its lease included, and leaves another token's open and the lease held",
    async (role) => {
      const { daemon, holder, input, leaseId, make, owner, queue, revoke, screen, socket, stream } =
        await farm(role);
      const operator = await make("op", "operator");
      const viewer = await make("watcher", "viewer");
      const waiter = await make("waiter", "agent");
      const { secret: handover } = await daemon.dispatch("lease.handover", { leaseId }, owner);

      const kept = {
        events: await stream("/events/stream", operator.secret),
        input: await socket("input", operator.secret),
      };
      const events = await stream("/events/stream", viewer.secret);
      const requested = await queue(waiter.secret);
      const request = await stream(`/lease-requests/${requested}/events`, waiter.secret);
      const leaseEvents = await stream(`/leases/${leaseId}/events`, holder.secret);
      const picture = await stream(`/leases/${leaseId}/stream`, holder.secret);
      const inputSocket = await socket("input", holder.secret);
      const tunnel = await socket("tunnel", holder.secret);
      const handedInput = await socket("input", handover);
      const handedPicture = await stream(`/leases/${leaseId}/stream`, handover);
      await vi.waitFor(() => expect(input.opened).toHaveLength(1), WAIT);
      await vi.waitFor(
        () => expect(picture.bytes().subarray(-KEYFRAME.length)).toEqual(KEYFRAME),
        WAIT,
      );
      const seen = picture.bytes().length;

      // why: a peer that never reads the close frame keeps its socket closing for 30 s; its messages must not reach the device meanwhile.
      const silent = await socket("input", holder.secret);
      silent.socket.pause();

      await revoke(viewer.token.id);
      await vi.waitFor(() => expect(events.ended()).toBe(true), WAIT);
      expect([request.ended(), leaseEvents.ended(), picture.ended()]).toEqual([
        false,
        false,
        false,
      ]);

      await revoke(waiter.token.id);
      await revoke(holder.token.id);
      const tap = JSON.stringify({ button: "home" });
      silent.socket.send(Buffer.concat([Buffer.from([0x04]), Buffer.from(tap)]));
      await vi.waitFor(() => {
        expect({
          handedPicture: handedPicture.ended(),
          leaseEvents: leaseEvents.ended(),
          picture: picture.ended(),
          request: request.ended(),
        }).toEqual({ handedPicture: true, leaseEvents: true, picture: true, request: true });
        expect({
          handedInput: handedInput.closed(),
          input: inputSocket.closed(),
          tunnel: tunnel.closed(),
        }).toEqual({ handedInput: REVOKED, input: REVOKED, tunnel: REVOKED });
      }, WAIT);
      expect(picture.bytes()).toHaveLength(seen);
      await vi.waitFor(() => expect(screen.closes()).toBe(1), WAIT);

      const button = JSON.stringify({ button: "back" });
      kept.input.socket.send(Buffer.concat([Buffer.from([0x04]), Buffer.from(button)]));
      await vi.waitFor(() => expect(input.opened[0]?.sent.length).toBeGreaterThan(0), WAIT);
      expect(input.opened[0]?.sent).toEqual([{ button: "back", kind: "button" }]);
      expect(kept.input.closed()).toBeUndefined();
      expect(kept.events.ended()).toBe(false);
      const { leases } = await daemon.dispatch("lease.list", {}, admin);
      expect(leases.map((lease) => lease.ownerId)).toEqual([holder.token.id]);
    },
  );
});
