import { describe, expect, it, vi } from "vitest";

import { GatewayRelay, type GatewayWorkerClient } from "../gateway/index.js";
import { agentAuth, buildHarness } from "../http/test-app.js";
import { makeLease } from "../http/test-fakes.js";
import { MAX_FILE_BYTES } from "../lease-files/index.js";
import { createGatewayLeaseFiles } from "./gateway-lease-files.js";

describe("a gateway's lease files", () => {
  it("refuses a declared size over the limit of a file or a folder with 413 FILE_TOO_LARGE in that kind's words, relays nothing, and its request line names the code", async () => {
    const relayed: string[] = [];
    const rig = buildHarness({
      leaseFiles: () =>
        createGatewayLeaseFiles({
          relay: (workerId) => {
            relayed.push(workerId);
            return Promise.resolve(new Response(null, { status: 204 }));
          },
          requesterPrefix: "gw:",
        }),
    });
    rig.registry.leases = [makeLease({ id: "lse_1", ownerId: "tok_agent" })];

    const answers = [];
    for (const [path, name] of [
      ["huge.bin", "huge.bin"],
      ["huge-dir/folder", "huge-dir"],
    ] as const) {
      const response = await rig.app.request(`/v1/leases/lse_1/files/${path}`, {
        headers: { ...agentAuth, "content-length": String(MAX_FILE_BYTES + 1) },
        method: "PUT",
      });
      answers.push({ body: await response.json(), name, status: response.status });
    }

    expect(answers).toEqual([
      {
        body: {
          error: {
            code: "FILE_TOO_LARGE",
            message: "File huge.bin is over the 2 GiB limit for one file",
            name: "huge.bin",
          },
        },
        name: "huge.bin",
        status: 413,
      },
      {
        body: {
          error: {
            code: "FILE_TOO_LARGE",
            message: "Folder huge-dir is over the 2 GiB limit for one folder",
            name: "huge-dir",
          },
        },
        name: "huge-dir",
        status: 413,
      },
    ]);
    expect(relayed).toEqual([]);
    expect(rig.logSink.records.filter((record) => record.message === "request")).toEqual(
      answers.map(() =>
        expect.objectContaining({
          fields: expect.objectContaining({ code: "FILE_TOO_LARGE", status: 413 }),
        }),
      ),
    );
  });

  it("answers a download and an upload whose caller disconnects before the worker answers with 499, as a worker answers a caller gone mid-upload, logs its request line with that status and logs no error", async () => {
    const seen = [];
    for (const method of ["GET", "PUT"] as const) {
      const { relay, sent } = silentWorkerRelay();
      const rig = buildHarness({
        leaseFiles: () =>
          createGatewayLeaseFiles({
            relay: (workerId, call) => relay.relay(workerId, call),
            requesterPrefix: "gw:",
          }),
      });
      rig.registry.leases = [
        Object.assign(makeLease({ id: "lse_1", ownerId: "tok_agent" }), { workerId: "wrk_a" }),
      ];
      const caller = new AbortController();
      const answer = Promise.resolve(
        rig.app.request("/v1/leases/lse_1/files/app.zip", {
          headers: agentAuth,
          method,
          signal: caller.signal,
          ...(method === "PUT" ? { body: new ReadableStream<Uint8Array>(), duplex: "half" } : {}),
        } as RequestInit),
      );
      await vi.waitFor(() => expect(sent).toEqual([{ method, target: "files" }]));

      // why: the reason @hono/node-server aborts a request's signal with when its client's connection closes.
      caller.abort("Client connection prematurely closed.");
      const settled = await answer.then(
        (response) => ({ status: response.status }),
        (error: unknown) => ({ thrown: String(error) }),
      );

      const records = rig.logSink.records;
      seen.push({
        answer: settled,
        errorLines: records
          .filter((record) => record.level === "error")
          .map((record) => record.message),
        method,
        requestLines: records
          .filter((record) => record.message === "request")
          .map((record) => record.fields?.["status"]),
      });
    }

    expect(seen).toEqual([
      { answer: { status: 499 }, errorLines: [], method: "GET", requestLines: [499] },
      { answer: { status: 499 }, errorLines: [], method: "PUT", requestLines: [499] },
    ]);
  });

  it("answers 499 when the caller leaves after the worker's 404 head and before its body, logs that request line and logs no error", async () => {
    const caller = new AbortController();
    let bodyRead = false;
    const rig = buildHarness({
      leaseFiles: () =>
        createGatewayLeaseFiles({
          relay: () =>
            Promise.resolve(
              new Response(
                new ReadableStream<Uint8Array>(
                  {
                    pull(controller) {
                      bodyRead = true;
                      caller.signal.addEventListener("abort", () =>
                        controller.error("Client connection prematurely closed."),
                      );
                      return new Promise(() => undefined);
                    },
                  },
                  { highWaterMark: 0 },
                ),
                { status: 404 },
              ),
            ),
          requesterPrefix: "gw:",
        }),
    });
    rig.registry.leases = [
      Object.assign(makeLease({ id: "lse_1", ownerId: "tok_agent" }), { workerId: "wrk_a" }),
    ];
    const answer = Promise.resolve(
      rig.app.request("/v1/leases/lse_1/files/app.zip", {
        headers: agentAuth,
        signal: caller.signal,
      }),
    );
    await vi.waitFor(() => expect(bodyRead).toBe(true));
    caller.abort("Client connection prematurely closed.");
    const settled = await answer.then(
      (response) => ({ status: response.status }),
      (error: unknown) => ({ thrown: String(error) }),
    );

    expect({
      answer: settled,
      errorLines: rig.logSink.records
        .filter((record) => record.level === "error")
        .map((record) => record.message),
      requestLines: rig.logSink.records
        .filter((record) => record.message === "request")
        .map((record) => record.fields?.["status"]),
    }).toEqual({ answer: { status: 499 }, errorLines: [], requestLines: [499] });
  });
});

// why: a worker that opens the channel and takes the request but never answers, so the caller leaves before any head.
function silentWorkerRelay() {
  const sent: { readonly method: string; readonly target: string }[] = [];
  const client = {
    openChannel: () =>
      Promise.resolve({
        abort: () => undefined,
        id: "chan-1",
        readable: new ReadableStream<Uint8Array>(),
        writable: new WritableStream<Uint8Array>(),
      }),
    relayCancel: () => Promise.resolve({}),
    relayRequest: (request: { readonly method: string; readonly target: string }) => {
      sent.push({ method: request.method, target: request.target });
      return new Promise(() => undefined);
    },
  } as unknown as GatewayWorkerClient;
  const relay = new GatewayRelay({
    directory: {
      target: (workerId) =>
        workerId === "wrk_a"
          ? {
              client: () => client,
              reachable: true,
              refresh: async () => undefined,
              tellDrained: async () => undefined,
              workerId,
            }
          : undefined,
    },
    uplinkSession: { channelErrorReason: () => undefined },
  });
  return { relay, sent };
}
