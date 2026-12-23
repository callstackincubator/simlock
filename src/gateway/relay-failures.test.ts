import { describe, expect, it } from "vitest";
import type { LinkChannelErrorReason } from "../link/index.js";
import {
  WORKER_ID,
  KIB,
  sleep,
  FakeChannel,
  FakeLink,
  setup,
  call,
  sentFrame,
  outcome,
  relayIdOf,
  readFailure,
  openedChannel,
} from "./test-relay.js";

async function readAll(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("no body");
  let bytes = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) return { bytes, state: "ended" as const };
      bytes += step.value.length;
    }
  } catch (error: unknown) {
    return {
      bytes,
      code: (error as { code?: unknown } | null)?.code,
      message: error instanceof Error ? error.message : String(error),
      state: "failed" as const,
    };
  }
}

describe("GatewayRelay bounding the head and the body", () => {
  it("ends a body that sends nothing for the idle bound with WORKER_UNREACHABLE, sends relay.cancel and aborts its channel", async () => {
    const { connection, relay } = await setup({ deadlineMs: 10_000, idleMs: 100 });
    const pending = relay.relay(WORKER_ID, call());
    const request = await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);
    connection.push("relay-head", { headers: [], requestId: request.id, status: 200 });
    const response = await pending;
    connection.reply(request.id, {});

    channel.feed(new Uint8Array(KIB));
    const result = await Promise.race([
      readAll(response),
      sleep(2_000).then(() => ({ state: "still open" as const })),
    ]);

    expect(result).toEqual({
      bytes: KIB,
      code: "WORKER_UNREACHABLE",
      message: `worker ${WORKER_ID} sent nothing on the relayed response for 100 ms`,
      state: "failed",
    });
    const cancel = await sentFrame(connection, "relay.cancel");
    expect(relayIdOf(cancel)).toBe(relayIdOf(request));
    expect(channel.aborted).toBe(true);
  });

  it("fails a relay whose head never arrives at the deadline, not at the shorter idle bound", async () => {
    const { connection, relay } = await setup({ deadlineMs: 150, idleMs: 50 });
    const pending = outcome(relay.relay(WORKER_ID, call()));
    await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);

    const failure = await pending;

    expect(failure).toEqual({
      code: "WORKER_UNREACHABLE",
      message: `worker ${WORKER_ID} did not finish the relayed request within 150 ms`,
      state: "rejected",
    });
    expect(channel.aborted).toBe(true);
  });
});

describe("GatewayRelay mapping a channel failure", () => {
  const before: readonly {
    readonly reason: LinkChannelErrorReason;
    readonly code: string;
    readonly message: string;
  }[] = [
    {
      code: "INTERNAL",
      message: `worker ${WORKER_ID} sent an invalid relay response`,
      reason: "invalid",
    },
    {
      code: "INTERNAL",
      message: `worker ${WORKER_ID} did not read the relayed request body for 60 s`,
      reason: "stalled",
    },
    {
      code: "WORKER_UNREACHABLE",
      message: `worker ${WORKER_ID} did not take the relayed request within 30 s`,
      reason: "not-accepted",
    },
  ];

  it.each(before)(
    "fails $reason before the head with $code and the message the table names",
    async ({ code, message, reason }) => {
      const { connection, relay } = await setup();
      const pending = outcome(relay.relay(WORKER_ID, call()));
      await sentFrame(connection, "relay.request");
      const channel = await openedChannel(connection);

      channel.fail(reason);

      expect(await pending).toEqual({ code, message, state: "rejected" });
    },
  );

  it("fails closed before the head with WORKER_UNREACHABLE", async () => {
    const { connection, relay } = await setup();
    const pending = outcome(relay.relay(WORKER_ID, call()));
    await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);

    channel.fail("closed");

    expect(await pending).toMatchObject({ code: "WORKER_UNREACHABLE", state: "rejected" });
  });

  it("lets the relay.request answer decide when the peer aborts before the head", async () => {
    const { connection, relay } = await setup();
    const pending = outcome(relay.relay(WORKER_ID, call()));
    const request = await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);

    channel.fail("aborted");
    connection.fail(request.id, "INTERNAL", "worker side exploded");

    expect(await pending).toEqual({
      code: "INTERNAL",
      message: "worker side exploded",
      state: "rejected",
    });
  });

  const after: readonly {
    readonly name: string;
    readonly run: (connection: FakeLink, channel: FakeChannel, id: number | string) => void;
    readonly expected: Record<string, unknown>;
  }[] = [
    {
      expected: {
        message: `worker ${WORKER_ID} sent an invalid relay response`,
        state: "rejected",
      },
      name: "invalid",
      run: (_connection, channel) => channel.fail("invalid"),
    },
    {
      expected: { code: "WORKER_UNREACHABLE", state: "rejected" },
      name: "closed",
      run: (_connection, channel) => channel.fail("closed"),
    },
    {
      expected: { message: expect.stringMatching(/fell behind for 60 s/), state: "rejected" },
      name: "stalled",
      run: (_connection, channel) => channel.fail("stalled"),
    },
    {
      expected: { message: "worker side exploded", state: "rejected" },
      name: "aborted by the peer, with a failed relay.request answer",
      run: (connection, channel, id) => {
        channel.fail("aborted");
        connection.fail(id, "INTERNAL", "worker side exploded");
      },
    },
    {
      expected: {
        message: `worker ${WORKER_ID} ended the relayed response early`,
        state: "rejected",
      },
      name: "aborted by the peer, with a relay.request that settles without an error",
      run: (connection, channel, id) => {
        channel.fail("aborted");
        connection.reply(id, {});
      },
    },
  ];

  it.each(after)("errors the caller's body for $name after the head", async ({ expected, run }) => {
    const { connection, relay } = await setup();
    const pending = relay.relay(WORKER_ID, call());
    const request = await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);
    connection.push("relay-head", { headers: [], requestId: request.id, status: 200 });
    const response = await pending;

    run(connection, channel, request.id);
    const read = await readFailure(response);

    expect(read).toMatchObject(expected);
  });
});

describe("GatewayRelay against a worker that breaks the protocol", () => {
  it("fails the relay with INTERNAL naming the worker, and sends relay.cancel, on a relay-head with status 101", async () => {
    const { connection, relay } = await setup();
    const pending = outcome(relay.relay(WORKER_ID, call()));
    const request = await sentFrame(connection, "relay.request");

    connection.push("relay-head", { headers: [], requestId: request.id, status: 101 });

    expect(await pending).toEqual({
      code: "INTERNAL",
      message: `worker ${WORKER_ID} sent an invalid relay response`,
      state: "rejected",
    });
    const cancel = await sentFrame(connection, "relay.cancel");
    expect(relayIdOf(cancel)).toBe(relayIdOf(request));
  });

  it("errors the caller's body with INTERNAL naming the worker, and sends relay.cancel, on a second relay-head", async () => {
    const { connection, relay } = await setup();
    const pending = relay.relay(WORKER_ID, call());
    const request = await sentFrame(connection, "relay.request");
    await openedChannel(connection);
    connection.push("relay-head", { headers: [], requestId: request.id, status: 200 });
    const response = await pending;

    connection.push("relay-head", { headers: [], requestId: request.id, status: 200 });
    const read = await readFailure(response);

    expect(read).toEqual({
      code: "INTERNAL",
      message: `worker ${WORKER_ID} sent an invalid relay response`,
      state: "rejected",
    });
    const cancel = await sentFrame(connection, "relay.cancel");
    expect(relayIdOf(cancel)).toBe(relayIdOf(request));
  });

  it("fails the relay with INTERNAL naming the worker, and sends relay.cancel, on a relay-head whose header value `Headers` refuses", async () => {
    const { connection, relay } = await setup();
    const pending = outcome(relay.relay(WORKER_ID, call()));
    const request = await sentFrame(connection, "relay.request");

    connection.push("relay-head", {
      headers: [["x-note", "€"]],
      requestId: request.id,
      status: 200,
    });

    expect(await pending).toEqual({
      code: "INTERNAL",
      message: `worker ${WORKER_ID} sent an invalid relay response`,
      state: "rejected",
    });
    const cancel = await sentFrame(connection, "relay.cancel");
    expect(relayIdOf(cancel)).toBe(relayIdOf(request));
  });

  it.each([
    { answer: {}, name: "{} with no head" },
    { answer: { cancelled: true }, name: "{ cancelled: true } when no cancel was sent" },
  ])(
    "fails the relay with INTERNAL saying the worker ended it without a response when relay.request answers $name",
    async ({ answer }) => {
      const { connection, relay } = await setup();
      const pending = outcome(relay.relay(WORKER_ID, call()));
      const request = await sentFrame(connection, "relay.request");

      connection.reply(request.id, answer);

      expect(await pending).toEqual({
        code: "INTERNAL",
        message: `worker ${WORKER_ID} ended the relay without a response`,
        state: "rejected",
      });
    },
  );

  it("errors the caller's body stream with the worker's message on an INTERNAL after the head", async () => {
    const { connection, relay } = await setup();
    const pending = relay.relay(WORKER_ID, call());
    const request = await sentFrame(connection, "relay.request");
    connection.push("relay-head", { headers: [], requestId: request.id, status: 200 });
    const response = await pending;

    connection.fail(request.id, "INTERNAL", "worker side exploded");

    const read = await readFailure(response);
    expect(read).toMatchObject({ message: "worker side exploded", state: "rejected" });
  });

  it("reads DAEMON_STOPPING from a worker as a lost uplink: WORKER_UNREACHABLE", async () => {
    const { connection, relay } = await setup();
    const pending = outcome(relay.relay(WORKER_ID, call()));
    const request = await sentFrame(connection, "relay.request");

    connection.fail(request.id, "DAEMON_STOPPING", "The daemon is stopping");

    expect(await pending).toMatchObject({ code: "WORKER_UNREACHABLE", state: "rejected" });
  });

  it("drops every hop-by-hop and framing header of a worker's relay head, in any case, and keeps `content-type`, on the response it hands the caller", async () => {
    const { connection, relay } = await setup();
    const pending = relay.relay(WORKER_ID, call());
    const request = await sentFrame(connection, "relay.request");
    await openedChannel(connection);

    connection.push("relay-head", {
      headers: [
        ["connection", "close"],
        ["Content-Length", "5"],
        ["keep-alive", "timeout=5"],
        ["proxy-authenticate", "Basic realm=worker"],
        ["proxy-authorization", "Basic worker-secret"],
        ["te", "trailers"],
        ["Te", "custom-checksum"],
        ["trailer", "X-Note"],
        ["TRANSFER-ENCODING", "chunked"],
        ["upgrade", "h2c"],
        ["content-type", "text/plain"],
      ],
      requestId: request.id,
      status: 200,
    });
    const response = await pending;

    expect([...response.headers.entries()]).toEqual([["content-type", "text/plain"]]);
  });
});

describe("GatewayRelay handing a worker's head to the caller", () => {
  async function answered(
    status: number,
    headers: readonly (readonly [string, string])[],
    expects?: "upload-chunk" | "artifact",
  ) {
    const { connection, relay } = await setup();
    const pending = relay.relay(WORKER_ID, {
      ...call(),
      ...(expects === undefined ? {} : { expects }),
    });
    const request = await sentFrame(connection, "relay.request");
    const channel = await openedChannel(connection);
    connection.push("relay-head", { headers, requestId: request.id, status });
    const response = await pending;
    return { channel, connection, response };
  }

  it("passes the headers it knows and every `simlock-` one, and drops any other", async () => {
    const known = [
      ["accept-ranges", "bytes"],
      ["cache-control", "no-store"],
      ["content-encoding", "gzip"],
      ["content-range", "bytes 0-1/2"],
      ["content-type", "text/plain"],
      ["etag", '"a"'],
      ["last-modified", "Tue, 22 Dec 2026 00:00:00 GMT"],
      ["range", "bytes=0-1"],
      ["simlock-content-length", "2"],
      ["simlock-stream-keyframe-ms", "5000"],
      ["vary", "accept"],
      ["x-agent-device-instance-mismatch", "true"],
      ["x-request-id", "r1"],
      ["x-upload-offset", "2"],
    ] as const;

    const { response } = await answered(200, [
      ...known,
      ["Set-Cookie", "a=b"],
      ["Location", "/elsewhere"],
      ["Refresh", "0"],
      ["Content-Security-Policy", "default-src *"],
      ["Content-Security-Policy-Report-Only", "default-src *"],
      ["Link", "</a.css>; rel=preload"],
      ["Content-Disposition", 'attachment; filename="a.txt"'],
      ["x-foo", "bar"],
      ["x-simlock-foo", "bar"],
    ]);

    expect([...response.headers.entries()]).toEqual(known);
  });

  it("answers a worker's 3xx as 502 and ends the relay, unless it is a 308 with a valid offset and no Location on an upload chunk", async () => {
    const offset = ["x-upload-offset", "5"] as const;
    const range = ["range", "bytes=0-4"] as const;
    const resumed = await Promise.all([
      answered(308, [offset, range], "upload-chunk"),
      answered(308, [offset], "upload-chunk"),
      answered(308, [range], "upload-chunk"),
    ]);
    const refused = await Promise.all([
      answered(308, [offset, ["location", "/elsewhere"]], "upload-chunk"),
      answered(308, [["x-upload-offset", "-5"]], "upload-chunk"),
      answered(308, [["range", "bytes=4-9"]], "upload-chunk"),
      answered(308, [], "upload-chunk"),
      answered(307, [offset], "upload-chunk"),
      answered(308, [offset], "artifact"),
      answered(308, [offset]),
      answered(302, [["location", "/elsewhere"]]),
      answered(304, []),
    ]);

    expect(resumed.map(({ response }) => response.status)).toEqual([308, 308, 308]);
    expect(resumed[0]?.response.headers.get("x-upload-offset")).toBe("5");
    expect(resumed[0]?.response.headers.get("range")).toBe("bytes=0-4");
    expect(refused.map(({ response }) => response.status)).toEqual(refused.map(() => 502));
    for (const { channel, connection, response } of refused) {
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: "INTERNAL" } });
      expect(channel.aborted).toBe(true);
      expect(connection.lastSentOf("relay.cancel")).toBeDefined();
    }
  });

  it("gives an artifact the worker's Content-Disposition when it is an attachment with a safe filename, else a bare attachment, and leaves a JSON answer that names none alone", async () => {
    const disposition = async (value: string | undefined, type = "image/png") => {
      const { response } = await answered(
        200,
        [
          ["content-type", type],
          ...(value === undefined ? [] : [["content-disposition", value] as const]),
        ],
        "artifact",
      );
      return response.headers.get("content-disposition");
    };
    const kept = [
      'attachment; filename="shot 1.png"',
      "attachment; filename=\"caf_.png\"; filename*=UTF-8''caf%C3%A9.png",
      "attachment",
    ];
    const replaced = [
      undefined,
      "inline",
      'inline; filename="a.png"',
      'attachment; filename="../a.png"',
      'attachment; filename="a\\b.png"',
      'attachment; filename=".profile"',
      'attachment; filename="a.png"; foo=bar',
      `attachment; filename="${"a".repeat(256)}"`,
      "attachment; filename=\"a.png\"; filename*=UTF-8''..%2Fa.png",
      "attachment; filename=\"a.png\"; filename*=UTF-8''a%0A.png",
      "attachment; filename=\"a.png\"; filename*=UTF-8''a%FF.png",
    ];

    expect(await Promise.all(kept.map((value) => disposition(value)))).toEqual(kept);
    expect(await Promise.all(replaced.map((value) => disposition(value)))).toEqual(
      replaced.map(() => "attachment"),
    );
    expect(await disposition(undefined, "application/json; charset=utf-8")).toBeNull();
    expect(await disposition("inline", "application/json")).toBe("attachment");
    expect(await disposition(undefined, "text/html;application/json")).toBe("attachment");
  });
});
