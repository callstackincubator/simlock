import { afterEach, describe, expect, it } from "vitest";
import { GatewayRelay, type GatewayWorkerClient, type WorkerDirectory } from "../gateway/index.js";
import { gatewayUplinkSession } from "./gateway-uplink-session.js";
import { linkPair, TYPE } from "../link/testing.js";
import { connectSimlockClient } from "../simlock-client/client.js";
import type { RelayTarget, TwoWayRelayTarget } from "./relay.js";
import type { DaemonServer } from "./server.js";
import {
  cleanUp,
  digestOf,
  gate,
  MIB,
  patternDigest,
  patternStream,
  readParts,
  settleWithin,
  sleep,
  startWorker,
  type WorkerFixture,
} from "./test-relay-support.js";
import { WORKER_ID, buildCall, spyOn } from "./test-relay-gateway.js";

const poll = <T>(read: () => T | Promise<T>, timeout = 5_000) => expect.poll(read, { timeout });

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

  it("a 65th relay to one worker starts once one of 64 ends, and not before", async () => {
    const releases: (() => void)[] = [];
    behavior = async () => {
      const held = gate();
      releases.push(held.open);
      await held.promise;
      return new Response("ok");
    };
    const { opened, relay } = await startPair();

    const calls = Array.from({ length: 65 }, () =>
      settleWithin(relay.relay(WORKER_ID, buildCall({})), 20_000),
    );
    await poll(() => targetCalls.length, 10_000).toBe(64);
    await sleep(200);
    const startedBeforeRelease = targetCalls.length;
    releases[0]?.();
    await poll(() => targetCalls.length, 10_000).toBe(65);
    for (const release of releases) release();
    const outcomes = await Promise.all(calls);

    expect(startedBeforeRelease).toBe(64);
    expect(opened()).toBe(65);
    expect(outcomes.map((outcome) => outcome.state)).toEqual(
      Array.from({ length: 65 }, () => "fulfilled"),
    );
  }, 60_000);

  it("with the worker's transport held so the {} answer overtakes a 20 MiB response, the caller still gets every byte, and its body ends only at the channel's end", async () => {
    behavior = () => Promise.resolve(new Response(patternStream(20 * MIB, 9)));
    const { pair, relay, spy } = await startPair();
    pair.workerEnd.hold();

    const pending = relay.relay(WORKER_ID, buildCall({}));
    await sleep(300);
    pair.workerEnd.release();
    const response = await pending;
    const digest = digestOf(await readParts(response.body));

    expect(digest).toBe(patternDigest(20 * MIB, 9));
    expect(spy.events).toContain("request-answered:{}");
  }, 60_000);
});
