import { request as httpRequest } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import type { LeaseFilesLimits } from "../lease-files/index.js";
import { TYPE } from "../link/testing.js";
import { tarOf } from "../test-support/tar.js";
import { MemoryFilesystem, NodeFilesystem, NodeTreeArchive } from "../ports/filesystem/index.js";
import type { DispatchSession } from "../dispatch/index.js";
import type { RelayTarget, TwoWayRelayTarget } from "./relay.js";
import type { DaemonServer } from "./server.js";
import {
  relayAdminSession,
  cleanUp,
  digestOf,
  MIB,
  KIB,
  patternBytes,
  patternDigest,
  patternStream,
  readParts,
  settleWithin,
  sleep,
  startFleet as startFleet_,
  type FleetExec,
  type FleetOptions,
} from "./test-relay-support.js";
import { buildCall } from "./test-relay-gateway.js";
import { AppFilesError, type AppFiles } from "../driver-api/io/app-files/index.js";
import type { PhysicalDriverDevice, VirtualDriverDevice } from "../driver-api/index.js";
import { FakeAppFiles } from "../driver-api/io/app-files/testing.js";

// why: the free disk of the host that runs the tests, below the worker's default disk-pressure threshold (10 GiB).
class LowDiskFilesystem extends NodeFilesystem {
  override diskFree(): Promise<number> {
    return Promise.resolve(5 * 1024 ** 3);
  }
}

const poll = <T>(read: () => T | Promise<T>, timeout = 5_000) => expect.poll(read, { timeout });

// why: the iOS driver's appFiles takes a simulator and refuses a physical iPhone.
class SimulatorOnlyAppFiles extends FakeAppFiles {
  override supports(device?: VirtualDriverDevice | PhysicalDriverDevice): boolean {
    return device?.physical === false;
  }
}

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

  const startFleet = (execCommand?: FleetExec, extra: Omit<FleetOptions, "execCommand"> = {}) =>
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

  async function fileRig(
    limits?: LeaseFilesLimits,
    fileSilenceMs?: number,
    filesystem?: NodeFilesystem,
    appFiles?: AppFiles,
  ) {
    const fleet = await startFleet(undefined, {
      ...(appFiles === undefined ? {} : { appFiles }),
      worker: {
        ...(limits === undefined ? {} : { leaseFilesLimits: limits }),
        ...(filesystem === undefined ? {} : { filesystem }),
      },
      ...(fileSilenceMs === undefined ? {} : { gateway: { fileSilenceMs } }),
    });
    const { secret, token } = await fleet.gateway.dispatch(
      "token.create",
      { label: "holder", role: "agent" },
      relayAdminSession,
    );
    const holder = agent({ principal: token.id });
    const grant = await fleet.gateway.dispatch(
      "lease.request",
      { model: "Pixel-A", noWait: true, platform: "android" },
      holder,
    );
    const callOn =
      (leaseId: string, bearer: string) =>
      (path: string, init: RequestInit = {}) =>
        fetch(`http://127.0.0.1:${String(fleet.port)}/v1/leases/${leaseId}/files${path}`, {
          ...init,
          headers: { authorization: `Bearer ${bearer}`, ...init.headers },
        });
    const call = callOn(grant.lease.id, secret);
    const base = `http://127.0.0.1:${String(fleet.port)}/v1/leases/${grant.lease.id}/files`;
    // why: `fetch` refuses a `Content-Length` that does not match its body, and the 2 GiB refusal is decided on the header alone.
    const declare = (path: string, bytes: number) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest(
          `${base}${path}`,
          {
            headers: { authorization: `Bearer ${secret}`, "content-length": String(bytes) },
            method: "PUT",
          },
          (response) => {
            const parts: Buffer[] = [];
            response.on("data", (part: Buffer) => parts.push(part));
            response.on("end", () =>
              resolve({
                body: Buffer.concat(parts).toString(),
                status: response.statusCode ?? 0,
              }),
            );
          },
        );
        request.on("error", reject);
        // why: a gateway that waits for the body instead of refusing the header must fail the assertion, not the test's timeout.
        request.setTimeout(5_000, () => {
          request.destroy();
          resolve({ body: "no answer within 5 s", status: 0 });
        });
        request.flushHeaders();
      });
    const channelsOpened = () => fleet.taps.flatMap((tap) => tap.binaries(TYPE.OPEN)).length;
    // why: CI saw NO_CAPACITY for a request right after the release, so the helper retries until the fleet can grant.
    const newLease = async () => {
      let granted: string | undefined;
      await poll(async () => {
        granted = await fleet.gateway
          .dispatch(
            "lease.request",
            { model: "Pixel-A", noWait: true, platform: "android" },
            holder,
          )
          .then(
            (next) => next.lease.id,
            () => undefined,
          );
        return granted !== undefined;
      }, 15_000).toBe(true);
      const leaseId = granted as string;
      return { call: callOn(leaseId, secret), leaseId };
    };
    const stranger = async () => {
      const other = await fleet.gateway.dispatch(
        "token.create",
        { label: "stranger", role: "agent" },
        relayAdminSession,
      );
      return callOn(grant.lease.id, other.secret);
    };
    return {
      ...fleet,
      call,
      channelsOpened,
      declare,
      holder,
      leaseId: grant.lease.id,
      newLease,
      secret,
      stranger,
    };
  }

  // why: a loaded machine can hand a request to the worker late; holding a connection's bytes back makes the upload reach the worker late, so the test must wait for it before it probes the name.
  async function lateProxy(port: number, holdMs: number) {
    const sockets = new Set<{ destroy: () => void }>();
    const server = createServer((client) => {
      sockets.add(client);
      client.pause();
      setTimeout(() => {
        const upstream = connect(port, "127.0.0.1");
        sockets.add(upstream);
        client.pipe(upstream).pipe(client);
        client.resume();
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
      }, holdMs);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          for (const socket of sockets) socket.destroy();
        }),
    );
    return (server.address() as { port: number }).port;
  }

  // why: `feed.write` resolving only means fetch took the first byte; the worker's store holds the name once its `.upload-<id>` file exists.
  async function uploadsOnWorker(directory: string) {
    const root = join(directory, "lease-files");
    const folders = await readdir(root).catch(() => []);
    const entries = await Promise.all(folders.map((folder) => readdir(join(root, folder))));
    return entries.flat().filter((entry) => entry.startsWith(".upload-")).length;
  }

  it("the file rig's worker stores an upload when the host has less free disk than the worker's default disk-pressure threshold", async () => {
    const { call } = await fileRig(undefined, undefined, new LowDiskFilesystem());

    const put = await call("/fixture.bin", { body: "bytes", method: "PUT" });

    expect(put.status).toBe(201);
    expect(await put.json()).toEqual({ kind: "file", name: "fixture.bin", size: 5 });
  }, 30_000);

  it("through a gateway, a lease holder's PUT, GET, list and DELETE reach the lease's worker and answer as on a worker", async () => {
    const { call, channelsOpened, declare } = await fileRig({
      fileBytes: 32 * MIB,
      leaseBytes: 512 * MIB,
      silenceMs: 330_000,
    });
    const bytes = patternBytes(20 * MIB, 5);

    const put = await call("/fixture.tar", {
      body: patternStream(20 * MIB, 5),
      duplex: "half",
      method: "PUT",
    } as RequestInit);
    const get = await call("/fixture.tar");
    const ranged = await call("/fixture.tar", { headers: { range: "bytes=10-19" } });
    const listed = await call("");
    const deleted = await call("/fixture.tar", { method: "DELETE" });
    const after = await call("");
    const names = Array.from({ length: 10 }, (_, index) => `many-${String(index)}.bin`);
    const many = await Promise.all(
      names.map((name, index) =>
        call(`/${name}`, {
          body: patternStream(20 * MIB, 20 + index),
          duplex: "half",
          method: "PUT",
        } as RequestInit),
      ),
    );
    const stored = await (await call("")).json();
    const missing = await call("/missing.bin");
    const oversized = await call("/large.bin", {
      body: patternStream(33 * MIB, 6),
      duplex: "half",
      method: "PUT",
    } as RequestInit);
    const opened = channelsOpened();
    const tooLarge = await declare("/huge.bin", 2 * 1024 * MIB + 1);

    expect(put.status).toBe(201);
    expect(await put.json()).toEqual({ kind: "file", name: "fixture.tar", size: 20 * MIB });
    expect(get.status).toBe(200);
    expect(digestOf([new Uint8Array(await get.arrayBuffer())])).toBe(digestOf([bytes]));
    expect(get.headers.get("content-length")).toBe(String(20 * MIB));
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-length")).toBe("10");
    expect(ranged.headers.get("content-range")).toBe(`bytes 10-19/${String(20 * MIB)}`);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(bytes.subarray(10, 20));
    expect(await listed.json()).toMatchObject({
      files: [{ kind: "file", name: "fixture.tar", size: 20 * MIB }],
    });
    expect(deleted.status).toBe(204);
    expect(await after.json()).toEqual({ files: [] });
    expect(many.map((response) => response.status)).toEqual(names.map(() => 201));
    expect(stored).toMatchObject({ files: names.map((name) => ({ name, size: 20 * MIB })) });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "UNKNOWN_FILE" } });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      error: { code: "FILE_TOO_LARGE", name: "large.bin" },
    });
    expect(tooLarge.status).toBe(413);
    expect(JSON.parse(tooLarge.body)).toMatchObject({
      error: { code: "FILE_TOO_LARGE", name: "huge.bin" },
    });
    expect(channelsOpened()).toBe(opened);
  }, 120_000);

  // why: one rig runs a folder put, two refusals and a worker stop, and the stop is polled until the gateway answers WORKER_UNREACHABLE.
  it("through a gateway, the put of a folder reaches the lease's worker, which stores the tar's tree under the name", async () => {
    const rig = await fileRig({ fileBytes: 32 * MIB, leaseBytes: MIB, silenceMs: 330_000 });
    const { call, worker } = rig;
    const tar = tarOf([
      { content: "<plist/>", name: "Info.plist" },
      { name: "bin", type: "directory" },
      { content: "#!/bin/sh", mode: 0o755, name: "bin/run" },
    ]);

    const put = await call("/MyApp.app/folder", { body: tar, method: "PUT" });

    expect(put.status).toBe(201);
    expect(await put.json()).toEqual({ kind: "folder", name: "MyApp.app", size: 17 });
    const root = join(worker.directory, "lease-files");
    const [leaseFolder] = await readdir(root);
    const app = join(root, leaseFolder ?? "", "MyApp.app");
    expect(await readFile(join(app, "Info.plist"), "utf8")).toBe("<plist/>");
    expect(await readFile(join(app, "bin", "run"), "utf8")).toBe("#!/bin/sh");

    const full = await call("/Big.app/folder", {
      body: tarOf([{ content: "b".repeat(MIB), name: "big" }]),
      method: "PUT",
    });
    const declared = await rig.declare("/Huge.app/folder", 2 * 1024 * MIB + 1);
    await rig.gateway.dispatch("lease.release", { leaseId: rig.leaseId }, rig.holder);
    const next = await rig.newLease();
    await worker.worker.stop("test");
    await poll(
      async () => (await next.call("/Gone.app/folder", { body: tar, method: "PUT" })).status,
    ).toBe(503);

    expect(full.status).toBe(413);
    const fullBody = (await full.json()) as { error: { code: string; message: string } };
    expect(fullBody.error).toMatchObject({ code: "LEASE_FILES_FULL", leaseId: rig.leaseId });
    expect(fullBody.error.message).toContain(`Lease ${rig.leaseId} holds`);
    expect(declared.status).toBe(413);
    expect(JSON.parse(declared.body)).toMatchObject({
      error: { code: "FILE_TOO_LARGE", name: "Huge.app" },
    });
    expect(
      await (await next.call("/Gone.app/folder", { body: tar, method: "PUT" })).json(),
    ).toMatchObject({ error: { code: "WORKER_UNREACHABLE" } });
  }, 60_000);

  // why: one rig runs a push, two refusals, a lease release and a worker stop, and the stop is polled until the gateway answers WORKER_UNREACHABLE.
  it("through a gateway, a push reaches the worker's driver with an archive of the stored folder, and the driver's refusals (an unknown app, a path outside the app, a failed copy) and a stopped worker are answered", async () => {
    const appFiles = new FakeAppFiles(new NodeFilesystem());
    appFiles.installed = new Set(["com.acme.app"]);
    const rig = await fileRig(undefined, undefined, undefined, appFiles);
    const { call, worker } = rig;
    await call("/fixtures/folder", {
      body: tarOf([{ content: "A", name: "a.txt" }]),
      method: "PUT",
    });
    const push = (path: string, app: string) =>
      call(path, { body: JSON.stringify({ app, to: "Documents" }), method: "POST" });

    const pushed = await push("/fixtures/push", "com.acme.app");
    const unknown = await push("/fixtures/push", "com.acme.nope");
    appFiles.failure = new Error("adb push exited 1");
    const failed = await push("/fixtures/push", "com.acme.app");
    appFiles.failure = new AppFilesError("BAD_REQUEST", "Documents is not a path inside the app");
    const outside = await push("/fixtures/push", "com.acme.app");
    appFiles.failure = undefined;
    await rig.gateway.dispatch("lease.release", { leaseId: rig.leaseId }, rig.holder);
    const next = await rig.newLease();
    await worker.worker.stop("test");
    await poll(
      async () =>
        (
          await next.call("/fixtures/push", {
            body: JSON.stringify({ app: "com.acme.app", to: "d" }),
            method: "POST",
          })
        ).status,
    ).toBe(503);

    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toEqual({
      app: "com.acme.app",
      name: "fixtures",
      to: "Documents",
    });
    expect(appFiles.writes).toHaveLength(1);
    expect(appFiles.writes[0]?.app).toBe("com.acme.app");
    expect(appFiles.writes[0]?.to).toBe("Documents");
    const tree = new MemoryFilesystem();
    await tree.mkdirp("/out");
    await new NodeTreeArchive(tree).unpack(
      "/out",
      new Blob([appFiles.writes[0]?.archive ?? new Uint8Array()]).stream(),
      { links: "refuse", strip: 0 },
    );
    expect(await tree.readFile("/out/a.txt")).toBe("A");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: {
        app: "com.acme.nope",
        code: "UNKNOWN_APP",
        message: "com.acme.nope is not installed on the leased device",
      },
    });
    expect(outside.status).toBe(400);
    expect(await outside.json()).toEqual({
      error: { code: "BAD_REQUEST", message: "Documents is not a path inside the app" },
    });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({
      error: {
        app: "com.acme.app",
        code: "APP_FILES_FAILED",
        message: "Copying into com.acme.app failed: adb push exited 1",
      },
    });
    expect(
      await (
        await next.call("/fixtures/push", {
          body: JSON.stringify({ app: "com.acme.app", to: "d" }),
          method: "POST",
        })
      ).json(),
    ).toMatchObject({ error: { code: "WORKER_UNREACHABLE" } });
  }, 60_000);

  it("through a gateway, a pull stores a file of the app's container in the lease's folder, where a get reads it, and answers UNKNOWN_FILE for a path that is not there and the driver's failure as APP_FILES_FAILED", async () => {
    const appFiles = new FakeAppFiles(new NodeFilesystem());
    appFiles.serve(
      "com.acme.app",
      "Documents/out.txt",
      tarOf([{ content: "hello", name: "out.txt" }]),
    );
    const rig = await fileRig(undefined, undefined, undefined, appFiles);
    const pull = (from: string) =>
      rig.call("/out.txt/pull", {
        body: JSON.stringify({ app: "com.acme.app", from }),
        method: "POST",
      });

    const pulled = await pull("Documents/out.txt");
    const read = await rig.call("/out.txt");
    const missing = await pull("Documents/nope.txt");
    appFiles.failure = new Error("adb pull exited 1");
    const failed = await pull("Documents/out.txt");

    expect(pulled.status).toBe(201);
    expect(await pulled.json()).toEqual({ kind: "file", name: "out.txt", size: 5 });
    expect(await read.text()).toBe("hello");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: {
        code: "UNKNOWN_FILE",
        message: "No Documents/nope.txt in com.acme.app",
        name: "Documents/nope.txt",
      },
    });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({
      error: {
        app: "com.acme.app",
        code: "APP_FILES_FAILED",
        message: "Copying out of com.acme.app failed: adb pull exited 1",
      },
    });
  });

  // why: the test starts two fleets, a gateway and a worker each, one after the other.
  it("through a gateway, a push answers 409 APP_FILES_UNSUPPORTED when the worker's driver has no copy into apps, and when the lease is on a physical iPhone", async () => {
    const unsupported = {
      error: {
        code: "APP_FILES_UNSUPPORTED",
        message: "App files need an iOS simulator, an Android emulator or an Android phone",
      },
    };
    const folder = { body: tarOf([{ content: "A", name: "a.txt" }]), method: "PUT" };
    const push = JSON.stringify({ app: "com.acme.app", to: "Documents" });
    const bare = await fileRig();
    await bare.call("/fixtures/folder", folder);
    const bareAnswer = await bare.call("/fixtures/push", { body: push, method: "POST" });

    const appFiles = new SimulatorOnlyAppFiles(new NodeFilesystem());
    const phoneId = "00008110-001A2B3C4D5E";
    const fleet = await startFleet(undefined, {
      appFiles,
      driver: {
        knownModels: ["iPhone 15"],
        physicalDevices: [
          { class: "phone", ids: [phoneId], model: "iPhone 15", osVersion: "18.4" },
        ],
        platform: "ios",
      },
    });
    fleet.driver.setPhysicalPresence(phoneId, true);
    await fleet.worker.worker.dispatch(
      "device.add",
      { id: phoneId, platform: "ios" },
      relayAdminSession,
    );
    const { secret, token } = await fleet.gateway.dispatch(
      "token.create",
      { label: "phone-holder", role: "agent" },
      relayAdminSession,
    );
    // why: the gateway learns the worker's enrolled devices from its next report, so the first requests can still find no physical match.
    let granted: Awaited<ReturnType<typeof fleet.gateway.dispatch<"lease.request">>> | undefined;
    await poll(async () => {
      granted = await fleet.gateway.dispatch(
        "lease.request",
        { model: "iPhone 15", noWait: true, physical: true, platform: "ios" },
        agent({ principal: token.id }),
      );
      return granted !== undefined;
    }, 15_000).toBe(true);
    const lease = granted as NonNullable<typeof granted>;
    const callPhone = (path: string, init: RequestInit) =>
      fetch(`http://127.0.0.1:${String(fleet.port)}/v1/leases/${lease.lease.id}/files${path}`, {
        ...init,
        headers: { authorization: `Bearer ${secret}` },
      });
    await callPhone("/fixtures/folder", folder);
    const phoneAnswer = await callPhone("/fixtures/push", { body: push, method: "POST" });

    expect(lease.device.physical).toBe(true);
    expect(bareAnswer.status).toBe(409);
    expect(await bareAnswer.json()).toEqual(unsupported);
    expect(phoneAnswer.status).toBe(409);
    expect(await phoneAnswer.json()).toEqual(unsupported);
    expect(appFiles.writes).toEqual([]);
  }, 60_000);

  it("through a gateway, the get of a folder streams the worker's tar of it, and a name the worker does not hold answers its UNKNOWN_FILE", async () => {
    const rig = await fileRig({ fileBytes: 32 * MIB, leaseBytes: MIB, silenceMs: 330_000 });
    const { call } = rig;
    await call("/MyApp.app/folder", {
      body: tarOf([
        { content: "<plist/>", name: "Info.plist" },
        { name: "bin", type: "directory" },
        { content: "#!/bin/sh", mode: 0o755, name: "bin/run" },
      ]),
      method: "PUT",
    });

    const got = await call("/MyApp.app/folder");

    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(got.headers.get("cache-control")).toBe("no-store");
    const received = new MemoryFilesystem();
    await received.mkdirp("/out");
    await new NodeTreeArchive(received).unpack("/out", got.body as ReadableStream<Uint8Array>, {
      links: "refuse",
      strip: 0,
    });
    expect(await received.readFile("/out/Info.plist")).toBe("<plist/>");
    expect(await received.readFile("/out/bin/run")).toBe("#!/bin/sh");
    const missing = await call("/Nope.app/folder");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: { code: "UNKNOWN_FILE", name: "Nope.app" },
    });
  });

  it("through a gateway, a PUT of a name whose upload is still arriving gets 409 FILE_BUSY, once that upload has reached the worker late and is still arriving", async () => {
    const rig = await fileRig({ fileBytes: 32 * MIB, leaseBytes: 512 * MIB, silenceMs: 330_000 });
    const late = await lateProxy(rig.port, 500);
    const busy = new TransformStream<Uint8Array>();
    const holding = fetch(
      `http://127.0.0.1:${String(late)}/v1/leases/${rig.leaseId}/files/busy.bin`,
      {
        body: busy.readable,
        duplex: "half",
        headers: { authorization: `Bearer ${rig.secret}` },
        method: "PUT",
      } as RequestInit,
    );
    const feed = busy.writable.getWriter();
    await feed.write(new Uint8Array(1));
    await poll(() => uploadsOnWorker(rig.worker.directory)).toBe(1);

    const second = await rig.call("/busy.bin", { body: "x", method: "PUT" });
    await feed.close();
    const first = await holding;

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "FILE_BUSY", name: "busy.bin" } });
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ kind: "file", name: "busy.bin", size: 1 });
  }, 30_000);

  it("through a gateway, a caller that does not hold the lease gets 404 UNKNOWN_LEASE, and a lease whose worker is gone gets 503 WORKER_UNREACHABLE", async () => {
    const rig = await fileRig({ fileBytes: 32 * MIB, leaseBytes: MIB, silenceMs: 330_000 });
    const asStranger = await rig.stranger();
    const routes = (call: typeof rig.call) => [
      () => call("/fixture.tar", { body: "x", method: "PUT" }),
      () => call("/fixture.tar"),
      () => call("/fixture.tar", { method: "DELETE" }),
      () => call(""),
    ];

    const refused = await Promise.all(routes(asStranger).map((send) => send()));
    const full = await rig.call("/big.bin", { body: new Uint8Array(MIB + 1), method: "PUT" });
    const feed = new TransformStream<Uint8Array>();
    const writer = feed.writable.getWriter();
    const running = rig.call("/running.bin", {
      body: feed.readable,
      duplex: "half",
      method: "PUT",
    } as RequestInit);
    await writer.write(new Uint8Array(1));
    await poll(async () => (await rig.call("")).status).toBe(200);
    await rig.gateway.dispatch("lease.release", { leaseId: rig.leaseId }, rig.holder);
    await writer.write(new Uint8Array(1));
    await writer.close();
    const ended = await running;
    const next = await rig.newLease();
    await rig.worker.worker.stop("test");
    await poll(async () => (await next.call("")).status).toBe(503);

    expect(refused.map((response) => response.status)).toEqual([404, 404, 404, 404]);
    for (const response of refused) {
      expect(await response.json()).toMatchObject({
        error: { code: "UNKNOWN_LEASE", leaseId: rig.leaseId },
      });
    }
    expect(full.status).toBe(413);
    const fullBody = (await full.json()) as {
      error: { code: string; message: string; leaseId: string };
    };
    expect(fullBody.error).toMatchObject({ code: "LEASE_FILES_FULL", leaseId: rig.leaseId });
    expect(fullBody.error.message).toContain(`Lease ${rig.leaseId} holds`);
    expect(ended.status).toBe(404);
    const endedBody = (await ended.json()) as {
      error: { code: string; message: string; leaseId: string };
    };
    expect(endedBody.error).toMatchObject({ code: "UNKNOWN_LEASE", leaseId: rig.leaseId });
    expect(endedBody.error.message).toBe(`Unknown lease: ${rig.leaseId}`);
    expect(await (await next.call("")).json()).toMatchObject({
      error: { code: "WORKER_UNREACHABLE" },
    });
  }, 60_000);

  it("through a gateway, a file upload is cut only by 330 s of silence, not by 330 s in total", async () => {
    const { call } = await fileRig(undefined, 1_000);
    const pieces = 12;
    let sent = 0;
    const flowing = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(300);
        controller.enqueue(new Uint8Array(KIB));
        sent += 1;
        if (sent === pieces) controller.close();
      },
    });
    const silent = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(KIB));
      },
    });

    const slow = await call("/slow.bin", {
      body: flowing,
      duplex: "half",
      method: "PUT",
    } as RequestInit);
    const stalled = await settleWithin(
      call("/stalled.bin", { body: silent, duplex: "half", method: "PUT" } as RequestInit),
      6_000,
    );

    expect(slow.status).toBe(201);
    expect(await slow.json()).toEqual({ kind: "file", name: "slow.bin", size: pieces * KIB });
    expect(stalled).toMatchObject({ state: "fulfilled", value: { status: 408 } });
    const body = await (stalled as { value: Response }).value.json();
    expect(body).toEqual({
      error: {
        code: "UPLOAD_STALLED",
        message: "No bytes of stalled.bin arrived for 1 s",
        name: "stalled.bin",
      },
    });
    expect((await (await call("")).json()) as { files: { name: string }[] }).toEqual({
      files: [{ kind: "file", name: "slow.bin", size: pieces * KIB }],
    });
  }, 30_000);

  it("a 20 MiB PUT body arrives at the target byte for byte, and a 20 MiB response body comes back byte for byte", async () => {
    let received = "";
    behavior = async (request) => {
      received = digestOf(await readParts(request.body));
      return new Response(patternStream(20 * MIB, 9));
    };
    const { relay, taps, workerId } = await startFleet();

    const response = await relay.relay(
      workerId,
      buildCall({ body: patternStream(20 * MIB, 5), method: "PUT" }),
    );
    const back = digestOf(await readParts(response.body));
    const dataBytes = taps
      .flatMap((tap) => tap.binaries(TYPE.DATA))
      .reduce((total, envelope) => total + envelope.payload.length, 0);

    expect(received).toBe(patternDigest(20 * MIB, 5));
    expect(back).toBe(patternDigest(20 * MIB, 9));
    expect(dataBytes).toBeGreaterThanOrEqual(20 * MIB);
  }, 120_000);

  it("an empty upload (0 bytes) reaches the target as an empty body, and a GET relays as before", async () => {
    const lengths: number[] = [];
    behavior = async (request) => {
      lengths.push((await request.arrayBuffer()).byteLength);
      return new Response("fine");
    };
    const { relay, workerId } = await startFleet();

    const put = await relay.relay(
      workerId,
      buildCall({ body: patternStream(0, 1), method: "PUT" }),
    );
    const get = await relay.relay(workerId, buildCall({}));

    expect(await put.text()).toBe("fine");
    expect(await get.text()).toBe("fine");
    expect(lengths).toEqual([0, 0]);
  }, 30_000);
});
