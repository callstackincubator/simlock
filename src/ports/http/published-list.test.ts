import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { FetchPublishedListReader } from "./published-list.js";

const servers: Server[] = [];
const reader = new FetchPublishedListReader();

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/list`;
}

function read(url: string, options: { readonly etag?: string; readonly timeoutMs?: number } = {}) {
  return reader.read({
    maxBytes: 1_000,
    signal: new AbortController().signal,
    timeoutMs: 10_000,
    url,
    ...options,
  });
}

function readRange(url: string) {
  return reader.readRange({
    end: 100,
    signal: new AbortController().signal,
    start: 95,
    timeoutMs: 10_000,
    totalBytes: 100,
    url,
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// why: an adapter over fetch, proven by what a real HTTP server sees and by answers no fake can show.
describe("FetchPublishedListReader", () => {
  it("answers the list and its ETag, says unchanged for that ETag, and sends nothing about the machine or a credential", async () => {
    const seen: Record<string, unknown>[] = [];
    const url = await serve((request, response) => {
      seen.push(request.headers);
      if (request.headers["if-none-match"] === '"one"') response.writeHead(304).end();
      else response.writeHead(200, { etag: '"one"', "set-cookie": "id=1" }).end("rows");
    });

    expect(await read(url)).toEqual({
      body: Buffer.from("rows"),
      etag: '"one"',
      unchanged: false,
    });
    expect(await read(url, { etag: '"one"' })).toEqual({ unchanged: true });
    expect([...new Set(seen.flatMap((headers) => Object.keys(headers)))].sort()).toEqual([
      "accept",
      "accept-encoding",
      "accept-language",
      "cache-control",
      "connection",
      "host",
      "if-none-match",
      "pragma",
      "sec-fetch-mode",
      "user-agent",
    ]);
    expect(seen.map((headers) => [headers["user-agent"], headers["accept-language"]])).toEqual([
      ["node", "*"],
      ["node", "*"],
    ]);
  });

  it("rejects a list that is missing, redirected, cut off, endless, silent or stops half way", async () => {
    const answers: Record<string, RequestListener> = {
      "cut off": (_request, response) => {
        response.writeHead(200, { "content-length": "500" });
        response.write("half", () => response.destroy());
      },
      endless: (_request, response) => {
        const more = (): void => {
          while (!response.destroyed && response.write(Buffer.alloc(65_536)));
        };
        response.on("drain", more);
        more();
      },
      missing: (_request, response) => void response.writeHead(404).end("no"),
      redirected: (request, response) => {
        if (request.url === "/other") response.writeHead(200).end("rows");
        else response.writeHead(302, { location: "/other" }).end();
      },
      silent: () => undefined,
      "stops half way": (_request, response) => void response.writeHead(200).write("half"),
      "unchanged, unasked": (_request, response) => void response.writeHead(304).end(),
    };
    for (const [name, handler] of Object.entries(answers)) {
      const waits = name === "silent" || name === "stops half way";
      const url = await serve(handler);
      await expect(read(url, waits ? { timeoutMs: 50 } : {}), name).rejects.toThrow(
        name === "endless" ? "longer than 1000 bytes" : undefined,
      );
    }
  });

  it("answers exactly the range asked for, and rejects a whole file, another range, a file of another length and a short answer", async () => {
    let asked: string | undefined;
    const answer = (status: number, range: string, body: string): RequestListener => {
      return (request, response) => {
        asked = request.headers.range;
        response.writeHead(status, { "content-range": range }).end(body);
      };
    };

    const url = await serve(answer(206, "bytes 95-99/100", "tails"));
    expect(Buffer.from(await readRange(url)).toString()).toBe("tails");
    expect(asked).toBe("bytes=95-99");
    for (const [name, handler] of [
      ["a whole file", answer(200, "bytes 95-99/100", "tails")],
      ["another range", answer(206, "bytes 0-4/100", "tails")],
      ["another length", answer(206, "bytes 95-99/900", "tails")],
      ["short", answer(206, "bytes 95-99/100", "tai")],
      ["long", answer(206, "bytes 95-99/100", "tails and more")],
    ] as const) {
      await expect(readRange(await serve(handler)), name).rejects.toThrow();
    }
  });
});
