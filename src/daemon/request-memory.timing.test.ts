import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHeapSpaceStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";

import { agentDeviceModuleWith, FakeAgentDevice } from "../agent-device/testing.js";
import { connectSimlock } from "../client/index.js";
import { fakeDeviceDataTables } from "../core/testing.js";
import type { DispatchSession } from "../dispatch/index.js";
import { FakeAppFiles } from "../driver-api/io/app-files/testing.js";
import { FakeInputFactory } from "../driver-api/io/input/testing.js";
import { encodeScreenMeta, type ScreenCapture } from "../driver-api/io/screen/index.js";
import { FakeDeviceTcp } from "../driver-api/io/tcp/testing.js";
import { FakeDriver } from "../driver-api/testing.js";
import { DECLARED_ROUTES } from "../http/route-declarations.js";
import { optionalModuleDescriptors } from "../module-registry/index.js";
import { optionalModules } from "../module-registry/loaders/index.js";
import { SystemClock } from "../ports/clock/index.js";
import { NodeFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import type { ProcessStreamOptions, StreamingProcessHandle } from "../ports/process/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { hostFakes, NoProcessRunner } from "../test-support/host-fakes.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { tarOf } from "../test-support/tar.js";
import { startDaemon, type StartDaemonOptions } from "./main.js";
import type { DaemonServer } from "./server.js";

const RUNS = 60;
// why: every HTTP request, an upgrade to a socket included, carries this much text of its own, so keeping one request costs more than the limit, and what a healthy one leaves for a while (a timer, a record) stays under it.
const PADDING = "p".repeat(6_000);
const LIMIT = 10_240;

const admin: DispatchSession = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "admin",
  role: "admin",
};

let numbers = 1_000;
const nextNumber = (): number => (numbers += 1);

const padding = (): Record<string, string> => ({
  // why: two, since a relayed header holds at most 8,192 characters.
  "x-padding-1": `${PADDING}${String(nextNumber())}`,
  "x-padding-2": `${PADDING}${String(nextNumber())}`,
});

/** why: a runner of its own per command, since the scripted one keeps every call it was given. */
class EchoRunner extends NoProcessRunner {
  override spawnStreaming(
    command: string,
    args: readonly string[] = [],
    options: ProcessStreamOptions = { onChunk: () => undefined },
  ): StreamingProcessHandle {
    const runner = new ScriptedProcessRunner([{ match: { args, command }, stdoutLines: ["ok"] }]);
    return runner.spawnStreaming(command, args, options);
  }
}

const screenCapture: ScreenCapture = {
  open: () => {
    const meta = encodeScreenMeta({ codec: "h264", fps: 30, height: 64, width: 32 });
    const body = new ReadableStream<Uint8Array>({ start: (screen) => screen.enqueue(meta) });
    return Promise.resolve({ body, close: () => Promise.resolve() });
  },
  unavailable: () => Promise.resolve(undefined),
};

const capabilities = Object.fromEntries(
  ["agent-device", "input", "stream", "tunnel"].map((name) => [name, { enabled: true }]),
);

// why: what a daemon keeps on purpose for an hour or a thousand events is kept for a moment, so it is not read as a leak.
const briefly = {
  devices: { deletedRetentionMs: 500 },
  eventBuffer: { capacity: 10 },
  lease: { endedIdRetentionMs: 500, requestRetentionMs: 500 },
};

interface Host {
  readonly call: (
    method: string,
    path: string,
    body?: unknown,
    status?: number,
    headers?: Readonly<Record<string, string>>,
  ) => Promise<string>;
  readonly daemon: DaemonServer;
  /** why: the agent-device calls and the lease cycles run as an agent; every other call as an operator. */
  readonly asAgent: Host["call"];
  readonly hangUp: (path: string) => Promise<void>;
  readonly port: number;
  readonly socket: (path: string) => Promise<void>;
}

async function hostOf(daemon: DaemonServer, port: number): Promise<Host> {
  const secretOf = async (role: "agent" | "operator") =>
    (await daemon.dispatch("token.create", { label: role, role }, admin)).secret;
  const operator = await secretOf("operator");
  const send = (token: string, method: string, path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${String(port)}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...padding(),
        ...init.headers,
      },
      method,
    });
  const callAs =
    (token: string): Host["call"] =>
    async (method, path, body, status = 200, headers = {}) => {
      const raw = body instanceof Uint8Array;
      const response = await send(token, method, path, {
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
        headers: {
          "content-type": raw ? "application/octet-stream" : "application/json",
          ...headers,
        },
      });
      const text = await response.text();
      // why: a stream answers 200 before its work fails, and then says so in an event.
      if (response.status !== status || text.includes("event: error")) {
        throw new Error(`${method} ${path} answered ${String(response.status)}: ${text}`);
      }
      return text;
    };
  return {
    asAgent: callAs(await secretOf("agent")),
    call: callAs(operator),
    daemon,
    hangUp: async (path) => {
      const caller = new AbortController();
      const response = await send(operator, "GET", path, { signal: caller.signal });
      if (response.status !== 200) throw new Error(`${path} answered ${await response.text()}`);
      await response.body?.getReader().read();
      caller.abort();
    },
    port,
    socket: (path) =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${String(port)}${path}`, {
          headers: { ...padding(), authorization: `Bearer ${operator}` },
        });
        socket.once("open", () => socket.close());
        socket.once("close", () => resolve());
        socket.once("error", reject);
      }),
  };
}

async function startHosts() {
  const root = await mkdtemp(join(tmpdir(), "sl-mem-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const agentDevice = new FakeAgentDevice();
  agentDevice.listDevices([]);
  agentDevice.serveArtifact({ contentLength: "size", size: PADDING.length });
  const appFiles = new FakeAppFiles(new NodeFilesystem());
  appFiles.serve("com.acme.app", "Documents/a.txt", tarOf([{ content: "A", name: "a.txt" }]));
  const start = (name: string, options: StartDaemonOptions) =>
    startDaemon({
      ...hostFakes(),
      clock: new SystemClock(),
      dataDirectory: join(root, name),
      logger: new NoopLogger(),
      optionalModules: [
        ...optionalModules.filter((module) => module.name !== "agent-device"),
        agentDeviceModuleWith({ phoneUpstream: new FakeAgentDevice(), upstream: agentDevice }),
      ],
      processRunner: new EchoRunner(),
      version: "1.0.0-e2e",
      ...options,
      configOverrides: { ...briefly, capabilities, ...options.configOverrides },
    });
  const untilTheEnd = async (starting: Promise<DaemonServer>) => {
    const daemon = await starting;
    onTestFinished(() => daemon.stop("test"));
    return daemon;
  };
  const startWorker = (name: string, place: StartDaemonOptions["configOverrides"]) => {
    const driver = new FakeDriver({
      appFiles,
      availableOsVersions: ["26.5"],
      clock: new SystemClock(),
      defaultModels: { phone: ["iPhone 16"] },
      deviceRoot: root,
      deviceTcp: new FakeDeviceTcp(),
      input: new FakeInputFactory({ height: 64, orientation: "portrait", width: 32 }),
      knownModels: ["iPhone 16"],
      modelClasses: { "iPhone 16": "phone" },
      passthrough: () => ({ args: ["list"], command: "simctl", env: {} }),
      passthroughTools: ["simctl"],
      physicalDevices: [
        { class: "phone", ids: ["PHONE-1"], model: "iPhone 16", osVersion: "26.5" },
        { class: "phone", ids: ["PHONE-2"], model: "iPhone 16", osVersion: "26.5" },
      ],
      platform: "ios",
      screenCapture,
    });
    for (const phone of ["PHONE-1", "PHONE-2"]) driver.setPhysicalPresence(phone, true);
    return start(name, {
      configOverrides: {
        capacity: { config: { maxRunning: 8 }, strategy: "fixed" },
        warmPool: { enabled: false },
        ...place,
      },
      deviceDataTables: fakeDeviceDataTables,
      drivers: [driver],
    });
  };
  const listening = (port: number) => ({ http: { enabled: true, host: "127.0.0.1", port } });

  const { port, started } = await startOnFreePort((free) =>
    untilTheEnd(
      start("gateway", {
        // why: pause and now are refused while `update.auto` is off.
        configOverrides: { ...listening(free), update: { auto: "latest" } },
        role: "gateway",
      }),
    ),
  );
  const url = `ws://127.0.0.1:${String(port)}`;
  const joiner = async (label: string) => {
    const { secret: token } = await started.dispatch(
      "token.create",
      { label, role: "worker" },
      admin,
    );
    return async () => {
      const daemon = await startWorker(label, { gateway: { label, token, url } });
      const workerId = await vi.waitFor(async () => {
        const { workers } = await started.dispatch("worker.list", {}, admin);
        const joined = workers.find((worker) => worker.label === label);
        expect(joined).toMatchObject({ connection: "connected" });
        expect(joined?.capabilities).toBeDefined();
        expect(joined?.catalogReadAt).toBeDefined();
        return joined?.id ?? "";
      });
      return { daemon, workerId };
    };
  };
  const { daemon: joined, workerId } = await (await joiner("w1"))();
  onTestFinished(() => joined.stop("test"));
  const visit = await joiner("w2");
  const alone = await startOnFreePort((free) => untilTheEnd(startWorker("alone", listening(free))));
  const worker = await hostOf(alone.started, alone.port);
  await worker.call("POST", "/v1/devices", { id: "PHONE-2", platform: "ios" });
  await leaseOn(worker.call, { physical: true });
  return {
    /** why: the fake keeps every call it was sent; what it keeps is no leak of the daemon's. */
    forgetCalls: () => {
      agentDevice.preflightHeaders.splice(0);
      agentDevice.requests.splice(0);
      agentDevice.uploads.splice(0);
      agentDevice.releaseReplies.splice(0);
      appFiles.writes.splice(0);
    },
    gateway: await hostOf(started, port),
    socketPath: join(root, "gateway", "daemon.sock"),
    /** why: a worker that restarts: it joins under the same token and folder each time. */
    visit: async () => (await visit()).daemon.stop("test"),
    worker,
    workerId,
  };
}

type Hosts = Awaited<ReturnType<typeof startHosts>>;

async function leaseOn(
  call: Host["call"],
  wanted: object = {},
): Promise<{ deviceId: string; leaseId: string; requestId: string }> {
  const { request } = JSON.parse(
    await call("POST", "/v1/lease-requests", { platform: "ios", ...wanted }, 201),
  ) as { request: { id: string } };
  const granted = JSON.parse(await call("GET", `/v1/lease-requests/${request.id}?wait=10`)) as {
    request: { lease: { deviceId: string; id: string } };
  };
  const { deviceId, id: leaseId } = granted.request.lease;
  return { deviceId, leaseId, requestId: request.id };
}

function agentDeviceOn({ asAgent }: Host) {
  const rpc = async (method: string, params: object) => {
    const body = { id: 1, jsonrpc: "2.0", method: `agent_device.${method}`, params };
    const answer = await asAgent("POST", "/v1/agent-device/rpc", body);
    if (!answer.includes('"result"')) throw new Error(`${method} answered ${answer}`);
  };
  const lease = (run: number) => ({
    clientId: "client-1",
    leaseId: run.toString(16).padStart(32, "0"),
    leaseProvider: "proxy",
    platform: "ios",
    runId: "run-1",
    ttlMs: 600_000,
  });
  const naming = (run: number) => ({ "x-agent-device-lease-id": lease(run).leaseId });
  return {
    allocate: (run: number) => rpc("lease.allocate", lease(run)),
    command: (command: string, run: number) =>
      rpc("command", { command, meta: { leaseId: lease(run).leaseId } }),
    get: (path: string, run: number) =>
      asAgent("GET", `/v1/agent-device${path}`, undefined, 200, naming(run)),
    heartbeat: (run: number) => rpc("lease.heartbeat", lease(run)),
    release: (run: number) => rpc("lease.release", lease(run)),
    /** why: the ticket's URL is on simlock's own origin, so the upload passes through it as well. */
    upload: async (run: number) => {
      const { upload } = JSON.parse(
        await asAgent("POST", "/v1/agent-device/upload/preflight", {}, 200, naming(run)),
      ) as { upload: { url: string } };
      const { pathname } = new URL(upload.url);
      await asAgent("PUT", pathname, new Uint8Array(PADDING.length), 200, naming(run));
    },
  };
}

// why: a string in place of a use says why no loop can drive that route.
type Use = (() => Promise<unknown>) | string;

/** why: keyed by `METHOD path` as declared, so a new route has to say here how it is used, or why it is not. */
function routeUses(
  { gateway, worker, workerId }: Hosts,
  { deviceId, leaseId: id }: Awaited<ReturnType<typeof leaseOn>>,
): Record<string, Use> {
  const { call, hangUp, socket } = gateway;
  const get =
    (path: string, host = gateway) =>
    () =>
      host.call("GET", path);
  const lease = `/v1/leases/${id}`;
  const cycle = async () => {
    const { leaseId, requestId } = await leaseOn(gateway.asAgent);
    await gateway.asAgent("GET", `/v1/lease-requests/${requestId}/events`);
    await gateway.asAgent("POST", `/v1/leases/${leaseId}/handovers`, undefined, 201);
    await gateway.asAgent("DELETE", `/v1/leases/${leaseId}`, undefined, 202);
  };
  // why: the one phone is leased for the whole test, so a request for a phone waits until it is cancelled.
  const cancelled = async () => {
    const wanted = { physical: true, platform: "ios" };
    const { request } = JSON.parse(
      await worker.asAgent("POST", "/v1/lease-requests", wanted, 201),
    ) as { request: { id: string } };
    await worker.asAgent("DELETE", `/v1/lease-requests/${request.id}`, undefined, 204);
  };
  const file = async () => {
    const path = `${lease}/files/f${String(nextNumber())}`;
    await call("PUT", path, new Uint8Array(PADDING.length), 201);
    await call("GET", path);
    await call("DELETE", path, undefined, 204);
  };
  const folder = async () => {
    const path = `${lease}/files/d${String(nextNumber())}`;
    await call("PUT", `${path}/folder`, tarOf([{ content: "A", name: "a.txt" }]), 201);
    await call("GET", `${path}/folder`);
    await call("POST", `${path}/push`, { app: "com.acme.app", to: "Documents" });
    await call("POST", `${path}/pull`, { app: "com.acme.app", from: "Documents/a.txt" }, 201);
    await call("DELETE", path, undefined, 204);
  };
  const drain = async () => {
    await call("POST", `/v1/workers/${workerId}/drain`);
    await call("DELETE", `/v1/workers/${workerId}/drain`);
  };
  const phone = async () => {
    await worker.call("POST", "/v1/devices", { id: "PHONE-1", platform: "ios" });
    await worker.call("PUT", "/v1/devices/PHONE-1/tags", { tags: ["lab"] });
    await worker.call("DELETE", "/v1/devices/PHONE-1");
  };
  const component = async () => {
    await worker.call("POST", "/v1/components/install", { platform: "ios", version: "27.0" });
    await worker.call("DELETE", "/v1/components/ios/27.0");
  };
  const baseline = async () => {
    const { leaseId } = await leaseOn(worker.asAgent);
    await worker.call("POST", "/v1/baselines", { leaseId, name: "checkout" });
    await worker.call("DELETE", "/v1/baselines/checkout");
  };
  const rollout = async () => {
    await call("POST", "/v1/update/pause");
    await call("POST", "/v1/update/now");
    await call("POST", "/v1/update/resume");
  };
  const ends = "ends or replaces the daemon it is sent to";
  const replaces = "ends and replaces the worker it names";
  return {
    "DELETE /v1/baselines/{name}": baseline,
    "DELETE /v1/components/{platform}/{version}": component,
    "DELETE /v1/devices/{id}": phone,
    "DELETE /v1/lease-requests/{id}": cancelled,
    "DELETE /v1/leases/{id}": cycle,
    "DELETE /v1/leases/{id}/files/{name}": file,
    "DELETE /v1/workers/{id}": "forgets a worker for good, and only one that is not connected",
    "DELETE /v1/workers/{id}/drain": drain,
    "GET /v1/attached-phones": get("/v1/attached-phones", worker),
    "GET /v1/baselines": get("/v1/baselines"),
    "GET /v1/catalog": get("/v1/catalog"),
    "GET /v1/components": get("/v1/components", worker),
    "GET /v1/config": get("/v1/config"),
    "GET /v1/devices": get("/v1/devices"),
    "GET /v1/events": get("/v1/events?limit=50"),
    "GET /v1/events/stream": () => hangUp("/v1/events/stream"),
    "GET /v1/healthz": get("/v1/healthz"),
    "GET /v1/identity": get("/v1/identity"),
    "GET /v1/inbox": get("/v1/inbox"),
    "GET /v1/lease-requests": get("/v1/lease-requests"),
    "GET /v1/lease-requests/{id}": cycle,
    "GET /v1/lease-requests/{id}/events": cycle,
    "GET /v1/leases": get("/v1/leases"),
    "GET /v1/leases/{id}": get(lease),
    "GET /v1/leases/{id}/events": () => hangUp(`${lease}/events`),
    "GET /v1/leases/{id}/files": get(`${lease}/files`),
    "GET /v1/leases/{id}/files/{name}": file,
    "GET /v1/leases/{id}/files/{name}/folder": folder,
    "GET /v1/leases/{id}/input": () => socket(`${lease}/input`),
    "GET /v1/leases/{id}/stream": () => hangUp(`${lease}/stream`),
    "GET /v1/leases/{id}/tunnel": () => socket(`${lease}/tunnel`),
    "GET /v1/session": () => socket("/v1/session"),
    "GET /v1/settings": get("/v1/settings"),
    "GET /v1/stats": get("/v1/stats?since=1h"),
    "GET /v1/status": get("/v1/status"),
    "GET /v1/stream/workers/{workerId}/devices/{deviceId}": () =>
      hangUp(`/v1/stream/workers/${workerId}/devices/${deviceId}`),
    "GET /v1/tokens": get("/v1/tokens"),
    "GET /v1/update/status": get("/v1/update/status"),
    "GET /v1/workers": get("/v1/workers"),
    "PATCH /v1/settings": () => call("PATCH", "/v1/settings", { "idle.shutdownAfterMs": 60_000 }),
    "POST /v1/baselines": baseline,
    "POST /v1/components/install": component,
    "POST /v1/devices": phone,
    "POST /v1/lease-requests": cycle,
    "POST /v1/leases/{id}/exec": () =>
      call("POST", `${lease}/exec`, { args: ["list"], tool: "simctl" }),
    "POST /v1/leases/{id}/files/{name}/pull": folder,
    "POST /v1/leases/{id}/files/{name}/push": folder,
    "POST /v1/leases/{id}/handovers": cycle,
    "POST /v1/leases/{id}/renew": () => call("POST", `${lease}/renew`, {}),
    "POST /v1/leases/{id}/rotate": () =>
      call("POST", `${lease}/rotate`, { orientation: "portrait" }),
    "POST /v1/restart": ends,
    "POST /v1/update": ends,
    "POST /v1/update/now": rollout,
    "POST /v1/update/pause": rollout,
    "POST /v1/update/resume": rollout,
    "POST /v1/workers/{id}/drain": drain,
    "POST /v1/workers/{id}/update": replaces,
    "PUT /v1/devices/{id}/tags": phone,
    "PUT /v1/leases/{id}/files/{name}": file,
    "PUT /v1/leases/{id}/files/{name}/folder": folder,
  };
}

async function otherUses({
  gateway,
  socketPath,
  visit,
  worker,
}: Hosts): Promise<Record<string, Use>> {
  const uses: Record<string, Use> = {
    "a call for a lease that is not there": () =>
      gateway.call("GET", "/v1/leases/lse_none", undefined, 404),
    // why: a frame on this socket has no headers to pad and a kept connection is about 4 KB, so four of them make one use.
    "four sessions on the daemon's socket": async () => {
      for (let session = 0; session < 4; session += 1) {
        const client = await connectSimlock({ endpoint: socketPath });
        await client.close();
      }
    },
  };
  for (const [name, host] of Object.entries({ gateway, "standalone worker": worker })) {
    const agentDevice = agentDeviceOn(host);
    const held = nextNumber();
    await agentDevice.allocate(held);
    for (const command of ["open", "snapshot", "devices"]) {
      uses[`agent-device ${command}, ${name}`] = () => agentDevice.command(command, held);
    }
    uses[`agent-device health, ${name}`] = () => agentDevice.get("/health", held);
    uses[`agent-device artifact, ${name}`] = () => agentDevice.get("/artifacts/a1", held);
    uses[`agent-device upload, ${name}`] = () => agentDevice.upload(held);
    uses[`agent-device heartbeat, ${name}`] = () => agentDevice.heartbeat(held);
    uses[`agent-device lease, ${name}`] = async () => {
      const run = nextNumber();
      await agentDevice.allocate(run);
      await agentDevice.release(run);
    };
  }
  uses["a worker that joins the gateway and leaves"] = visit;
  return uses;
}

// why: V8 compiles code as it gets used and drops code it has not run for a while, megabytes at a time, which would hide what a call keeps.
const COMPILED = /^(?:code|trusted)/;
const collect = (() => {
  setFlagsFromString("--no-flush-bytecode");
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
})();

async function heldBytes(): Promise<number> {
  // why: a timer turn between collections lets sockets finish closing and FinalizationRegistry callbacks run.
  for (let round = 0; round < 4; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    collect();
  }
  const data = getHeapSpaceStatistics().filter(({ space_name: name }) => !COMPILED.test(name));
  return data.reduce((sum, space) => sum + space.space_used_size, process.memoryUsage().external);
}

// why: the middle of three readings, since a buffer that grows or a cache that empties shows in one of them.
async function keptPerUse(use: () => Promise<unknown>, runs: number, forgetCalls: () => void) {
  const held: number[] = [];
  for (let window = 0; window < 4; window += 1) {
    for (let run = 0; run < runs; run += 1) await use();
    forgetCalls();
    held.push(await heldBytes());
  }
  const grown = held.slice(1).map((bytes, index) => (bytes - (held[index] ?? 0)) / runs);
  return grown.sort((a, b) => a - b)[1] ?? 0;
}

it("a gateway, its worker and a standalone worker keep under 10 KB of a call that has ended: each declared route no line here excuses, a session on the daemon's socket, agent-device's commands, leases, health, uploads and artifacts, and a worker that joins and leaves", async () => {
  const hosts = await startHosts();
  const routes = routeUses(hosts, await leaseOn(hosts.gateway.call));
  const declared = [
    ...DECLARED_ROUTES,
    ...optionalModuleDescriptors.flatMap((module) => module.http?.routes ?? []),
  ].map((route) => `${route.method.toUpperCase()} ${route.path.replaceAll(/:([^/]+)/g, "{$1}")}`);
  expect(Object.keys(routes).sort(), "routeUses names every declared route").toEqual(
    declared.sort(),
  );

  const uses = { ...routes, ...(await otherUses(hosts)) };
  const kept: Record<string, string> = {};
  for (const use of new Set(Object.values(uses))) {
    if (typeof use === "string") continue;
    // why: a worker's start and stop take a third of a second.
    const bytes = await keptPerUse(use, use === hosts.visit ? 10 : RUNS, hosts.forgetCalls);
    const names = Object.entries(uses).flatMap(([name, other]) => (other === use ? [name] : []));
    if (bytes > LIMIT) kept[names.join(", ")] = `${(bytes / 1024).toFixed(1)} KB a call`;
  }
  expect(kept).toEqual({});
});
