import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { GatewayRelay, type GatewayWorkerClient, type WorkerDirectory } from "../gateway/index.js";
import { gatewayUplinkSession } from "./gateway-uplink-session.js";
import { linkPair, TYPE } from "../link/testing.js";
import { connectSimlockClient } from "../simlock-client/client.js";
import type { DispatchSession } from "../dispatch/index.js";
import type { RelayTarget, TwoWayRelayTarget } from "./relay.js";
import type { StartDaemonOptions } from "./main.js";
import type { DaemonServer } from "./server.js";
import {
  cleanUp,
  gate,
  MIB,
  patternStream,
  settleWithin,
  startFleet as startFleet_,
  startWorker,
  type FleetExec,
  type WorkerFixture,
} from "./test-relay-support.js";
import { WORKER_ID, buildCall, spyOn } from "./test-relay-gateway.js";

describe("a gateway relaying to a worker", { timeout: 15_000 }, () => {
  const daemons: DaemonServer[] = [];

  const directories: string[] = [];

  let behavior: RelayTarget = () => Promise.resolve(new Response("ok"));

  const targetCalls: {
    url: string;
    method: string;
    headers: Headers;
    tenant: string;
    leaseId: string | undefined;
  }[] = [];

  let twoWayBehavior: TwoWayRelayTarget = () =>
    Promise.resolve(new Response(null, { status: 200 }));

  const twoWayTarget: TwoWayRelayTarget = (request, tenant, leaseId, pipe) =>
    twoWayBehavior(request, tenant, leaseId, pipe);

  const target: RelayTarget = (request, tenant, leaseId) => {
    targetCalls.push({
      headers: request.headers,
      leaseId,
      method: request.method,
      tenant,
      url: request.url,
    });
    return behavior(request, tenant, leaseId);
  };

  afterEach(async () => {
    behavior = () => Promise.resolve(new Response("ok"));
    twoWayBehavior = () => Promise.resolve(new Response(null, { status: 200 }));
    targetCalls.length = 0;
    await cleanUp(daemons, directories);
  });

  async function startPair(
    options: { readonly deadlineMs?: number; readonly idleMs?: number } = {},
  ) {
    const fixture: WorkerFixture = await startWorker(
      directories,
      daemons,
      { "agent-device": target, echo: target },
      { relayTwoWayTargets: { echo: twoWayTarget } },
    );
    const pair = linkPair();
    const gatewayEnd = pair.gatewayEnd;
    fixture.worker.acceptUplink(pair.worker);
    const connected = (await connectSimlockClient(
      { connection: pair.gateway, principal: "gw:test" },
      true,
    )) as GatewayWorkerClient;
    const { client, spy } = spyOn(connected);
    const directory: WorkerDirectory = {
      target: (workerId) =>
        workerId === WORKER_ID
          ? {
              client: () => client,
              reachable: true,
              refresh: async () => undefined,
              tellDrained: async () => undefined,
              workerId,
            }
          : undefined,
    };
    const makeRelay = (
      relayOptions: { readonly deadlineMs?: number; readonly idleMs?: number } = {},
    ) =>
      new GatewayRelay({
        directory,
        uplinkSession: gatewayUplinkSession,
        ...(relayOptions.deadlineMs === undefined ? {} : { deadlineMs: relayOptions.deadlineMs }),
        ...(relayOptions.idleMs === undefined ? {} : { idleMs: relayOptions.idleMs }),
      });
    const relay = makeRelay(options);
    const opened = () => pair.gatewayTap.binaries(TYPE.OPEN).length;
    return { fixture, gatewayEnd, makeRelay, opened, pair, relay, spy };
  }

  const startFleet = (
    execCommand?: FleetExec,
    extra: {
      readonly proxyAuth?: Record<string, unknown>;
      readonly worker?: Partial<StartDaemonOptions>;
      readonly gateway?: Partial<StartDaemonOptions>;
    } = {},
  ) =>
    startFleet_(
      { daemons, directories, target, twoWayTarget },
      { ...(execCommand === undefined ? {} : { execCommand }), ...extra },
    );

  const agent = (overrides: Partial<DispatchSession> = {}): DispatchSession => ({
    manageEventSubscription: () => undefined,
    via: "socket",
    principal: "fleet-agent-1",
    role: "agent",
    ...overrides,
  });

  it("while a 20 MiB relay runs, a lease.renew forwarded to the same worker answers", async () => {
    const midway = gate();
    let finished = false;
    behavior = async (request) => {
      const reader = request.body?.getReader();
      let total = 0;
      for (;;) {
        const step = await reader?.read();
        if (step === undefined || step.done) break;
        total += step.value.length;
        if (total >= 5 * MIB) midway.open();
      }
      finished = true;
      return new Response("done");
    };
    const { gateway, relay, workerId } = await startFleet();
    const grant = await gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", noWait: true, platform: "android" },
      agent(),
    );

    const pending = relay.relay(
      workerId,
      buildCall({ body: patternStream(20 * MIB, 5), method: "PUT" }),
    );
    await midway.promise;
    const renewed = await settleWithin(
      gateway.dispatch("lease.renew", { leaseId: grant.lease.id }, agent()),
      10_000,
    );
    const relayFinishedBeforeRenew = finished;
    const response = await pending;

    expect(renewed).toMatchObject({ state: "fulfilled", value: { id: grant.lease.id } });
    expect(relayFinishedBeforeRenew).toBe(false);
    expect(await response.text()).toBe("done");
  }, 120_000);

  it("a response the target streams in parts reaches the gateway caller part by part, before the target's body ends", async () => {
    const second = gate();
    behavior = () => {
      const encoder = new TextEncoder();
      let step = 0;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              step += 1;
              if (step === 1) controller.enqueue(encoder.encode("part-1"));
              else {
                await second.promise;
                controller.enqueue(encoder.encode("part-2"));
                controller.close();
              }
            },
          }),
        ),
      );
    };
    const { relay } = await startPair();

    const response = await relay.relay(WORKER_ID, buildCall({}));
    const reader = response.body?.getReader();
    const first = await settleWithin(reader?.read() ?? Promise.reject(new Error("no body")), 3_000);
    second.open();
    const rest = await settleWithin(reader?.read() ?? Promise.reject(new Error("no body")), 3_000);

    expect(
      first.state === "fulfilled" ? new TextDecoder().decode(first.value.value) : first.state,
    ).toBe("part-1");
    expect(
      rest.state === "fulfilled" ? new TextDecoder().decode(rest.value.value) : rest.state,
    ).toBe("part-2");
  }, 30_000);

  it.each([
    { method: "GET", status: 204 },
    { method: "GET", status: 205 },
    { method: "HEAD", status: 200 },
  ])(
    "a $status answer to a $method reaches the caller with a null body",
    async ({ method, status }) => {
      behavior = () => Promise.resolve(new Response(method === "HEAD" ? "x" : null, { status }));
      const { relay } = await startPair();

      const response = await relay.relay(WORKER_ID, buildCall({ method }));

      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    },
  );

  // why: agent-device is reached with `fetch`, which fails its whole answer when the request body it still sends errors; the caller sends no more until it is answered, so the `fetch` is waiting for the body when the answer comes.
  it.each([
    { answer: 0, name: "a 308 with no body", status: 308 },
    { answer: 3 * MIB, name: "a 308 with a 3 MiB body", status: 308 },
    { answer: 3 * MIB, name: "a 413 with a 3 MiB body", status: 413 },
  ])(
    "$name that an HTTP server behind the worker sends 8 MiB into an unfinished upload reaches the caller whole, and the rest of the upload is no longer read",
    async ({ answer, status }) => {
      const port = await serverAnsweringAfter(8 * MIB, status, answer);
      behavior = (request) =>
        fetch(`http://127.0.0.1:${String(port)}/`, {
          body: request.body,
          duplex: "half",
          method: "PUT",
          redirect: "manual",
          signal: request.signal,
        } as RequestInit);
      const { relay } = await startPair();
      const stopped = gate();
      let sent = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          cancel: () => stopped.open(),
          pull: (controller) => {
            if (sent === 8 * MIB) return new Promise<void>(() => undefined);
            sent += MIB;
            controller.enqueue(new Uint8Array(MIB));
            return undefined;
          },
        },
        { highWaterMark: 0 },
      );

      const response = await relay.relay(WORKER_ID, {
        ...buildCall({ body, method: "PUT" }),
        expects: "upload-chunk",
      });
      const read = await settleWithin(response.arrayBuffer());
      const end = await settleWithin(stopped.promise);

      expect(response.status).toBe(status);
      expect(response.headers.get("x-upload-offset")).toBe("7");
      expect(read.state === "fulfilled" ? read.value.byteLength : read).toBe(answer);
      expect(end.state).toBe("fulfilled");
    },
  );

  async function serverAnsweringAfter(
    received: number,
    status: number,
    answer: number,
  ): Promise<number> {
    const server = createServer((request, response) => {
      let bytes = 0;
      request.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes < received || response.headersSent) return;
        response.writeHead(status, { "x-upload-offset": "7" });
        response.end(Buffer.alloc(answer));
      });
      request.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    return (server.address() as AddressInfo).port;
  }
});
