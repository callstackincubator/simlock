import { basename, dirname } from "node:path";
import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { FakeHttpStreamClient } from "../ports/http/index.js";
import { MemoryFilesystem, NodeTreeArchive } from "../ports/filesystem/index.js";
import type { HttpStreamAnswer, HttpStreamRequest } from "../ports/http/index.js";
import { runCli } from "./index.js";
import { detachedGrant, fakeClient, outputCapture, realCliEnvironmentPorts } from "./test-index.js";
import { tarOf, type TarFixtureEntry } from "../test-support/tar.js";
import { FakeFarm } from "./test-remote.js";

const URL = "https://farm.example.com";
const AGENT_A = { SIMLOCK_AGENT_ID: "agent-a", SIMLOCK_TOKEN: "slk_t", SIMLOCK_URL: URL };

const lease = (id: string, requesterId: string) => ({ ...detachedGrant.lease, id, requesterId });

const answer = (status: number, body: unknown): HttpStreamAnswer => ({
  body: new Response(JSON.stringify(body)).body as ReadableStream<Uint8Array>,
  status,
});

async function drain(request: HttpStreamRequest): Promise<string> {
  return request.body === undefined ? "" : await new Response(request.body).text();
}

interface Options {
  readonly clock?: FakeClock;
  // why: a file that streams in this many one-byte pieces, as a 2 GiB build does in many.
  readonly pieces?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly leases?: readonly ReturnType<typeof lease>[];
  // why: a real filesystem leaves the bytes written so far when a stream fails; the in-memory one writes nothing, so a test asks for the leftover.
  readonly leavesPartial?: boolean;
  // why: files already in the working folder before the command runs.
  readonly existing?: Readonly<Record<string, string>>;
  // why: what a test needs in the working folder that a file with contents cannot say: a link, a socket, a file that fails when it is read.
  readonly prepare?: (filesystem: MemoryFilesystem) => Promise<void>;
}

async function workerRoutes(request: HttpStreamRequest): Promise<HttpStreamAnswer> {
  if (request.method === "PUT") return stored(request);
  if (request.method === "DELETE") return { body: new Response("").body as never, status: 204 };
  if (request.url.endsWith("/files")) {
    return answer(200, { files: [{ name: "app-debug.apk", size: 9 }] });
  }
  return { body: new Response("apk-bytes").body as never, status: 200 };
}

async function files(
  argv: readonly string[],
  reply: (request: HttpStreamRequest) => Promise<HttpStreamAnswer> = workerRoutes,
  options: Options = {},
) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/work/project/build");
  await filesystem.writeFileAtomic("/work/project/app-debug.apk", "apk-bytes");
  const leases = options.leases ?? [lease("lse_1", "agent-a")];
  const farm = new FakeFarm({ "lease.list": () => ({ leases }) });
  const stream = new FakeHttpStreamClient();
  stream.reply = reply;
  await filesystem.writeFileAtomic("/work/project/big.bin", "");
  for (const [name, contents] of Object.entries(options.existing ?? {})) {
    await filesystem.mkdirp(dirname(`/work/project/${name}`));
    await filesystem.writeFileAtomic(`/work/project/${name}`, contents);
  }
  await options.prepare?.(filesystem);
  if (options.leavesPartial === true) {
    const written = filesystem.writeFileStream.bind(filesystem);
    filesystem.writeFileStream = async (path, body, writeOptions) => {
      await filesystem.writeFileAtomic(path, "apk");
      await written(`${path}.discarded`, body, writeOptions);
      return 0;
    };
  }
  if (options.pieces !== undefined) {
    const pieces = options.pieces;
    const opened = filesystem.openFile.bind(filesystem);
    filesystem.openFile = async (path) =>
      basename(path) === "big.bin"
        ? {
            close: async () => undefined,
            read: () => {
              let sent = 0;
              return new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (sent === pieces) controller.close();
                  else controller.enqueue(new Uint8Array([sent++]));
                },
              });
            },
            size: pieces,
          }
        : opened(path);
  }
  const output = outputCapture(
    { ...realCliEnvironmentPorts(filesystem), clock: options.clock ?? new FakeClock(0) },
    options.env ?? AGENT_A,
  );
  const code = await runCli(argv, output.environmentWith({ httpStream: stream, webSocket: farm }));
  return { code, farm, filesystem, output, stream };
}

const stored = async (request: HttpStreamRequest) => {
  await drain(request);
  return answer(201, { name: request.url.split("/").at(-1), size: 9 });
};

describe("CLI: simlock files", () => {
  it("moves files to and from the lease's folder on its worker, and refuses what cannot be moved", async () => {
    let uploaded = "";
    const put = await files(["files", "put", "app-debug.apk"], async (request) => {
      uploaded = await drain(request);
      return answer(201, { kind: "file", name: "app-debug.apk", size: 9 });
    });
    expect(put.code).toBe(0);
    expect(put.stream.requests).toEqual([
      { method: "PUT", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/app-debug.apk` },
    ]);
    expect(uploaded).toBe("apk-bytes");
    expect(JSON.parse(put.output.stdout)).toEqual({
      kind: "file",
      lease: "lse_1",
      name: "app-debug.apk",
      size: 9,
    });

    const insecure = await files(["files", "list", "--allow-insecure-http"], undefined, {
      env: { ...AGENT_A, SIMLOCK_URL: "http://100.75.181.35:7300" },
    });
    expect(insecure.code).toBe(0);
    expect(insecure.farm.connections.map(({ url }) => url)).toEqual([
      "ws://100.75.181.35:7300/v1/session",
    ]);
    expect(insecure.stream.requests.map(({ url }) => url)).toEqual([
      "http://100.75.181.35:7300/v1/leases/lse_1/files",
    ]);

    const named = await files(["files", "put", "app-debug.apk", "--name", "app.apk"], stored);
    expect(named.stream.requests.map(({ url }) => url)).toEqual([
      `${URL}/v1/leases/lse_1/files/app.apk`,
    ]);
    expect(JSON.parse(named.output.stdout)).toMatchObject({ name: "app.apk" });

    const get = await files(["files", "get", "app-debug.apk"]);
    expect(get.code).toBe(0);
    expect(get.stream.requests).toEqual([
      { method: "GET", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/app-debug.apk` },
    ]);
    expect(get.output.stdout).toBe("apk-bytes");
    const saved = await files(["files", "get", "app-debug.apk", "-o", "copy.apk"]);
    expect(saved.code).toBe(0);
    expect(await saved.filesystem.readFile("/work/project/copy.apk")).toBe("apk-bytes");
    expect(saved.output.stdout).toBe("");

    const listed = await files(["files", "list"]);
    expect(listed.code).toBe(0);
    expect(listed.stream.requests).toEqual([
      { method: "GET", token: "slk_t", url: `${URL}/v1/leases/lse_1/files` },
    ]);
    expect(JSON.parse(listed.output.stdout)).toEqual({
      files: [{ name: "app-debug.apk", size: 9 }],
    });

    const removed = await files(["files", "rm", "app-debug.apk"]);
    expect(removed.code).toBe(0);
    expect(removed.stream.requests).toEqual([
      { method: "DELETE", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/app-debug.apk` },
    ]);
    expect(removed.output.stdout).toBe("");

    const failures: [string, readonly string[], number, string, number][] = [
      ["FILE_TOO_LARGE", ["put", "app-debug.apk"], 413, "FILE_TOO_LARGE", 1],
      ["LEASE_FILES_FULL", ["put", "app-debug.apk"], 413, "LEASE_FILES_FULL", 1],
      ["FILE_BUSY", ["put", "app-debug.apk"], 409, "FILE_BUSY", 1],
      ["INSUFFICIENT_DISK_SPACE", ["put", "app-debug.apk"], 422, "INSUFFICIENT_DISK_SPACE", 12],
      ["UPLOAD_STALLED", ["put", "app-debug.apk"], 408, "UPLOAD_STALLED", 1],
      ["UNKNOWN_LEASE", ["list"], 404, "UNKNOWN_LEASE", 1],
      ["UNKNOWN_FILE on get", ["get", "gone.apk"], 404, "UNKNOWN_FILE", 1],
      ["UNKNOWN_FILE on rm", ["rm", "gone.apk"], 404, "UNKNOWN_FILE", 1],
      ["UNAUTHENTICATED", ["get", "app-debug.apk"], 401, "UNAUTHENTICATED", 1],
    ];
    for (const [title, words, status, code, exit] of failures) {
      const result = await files(["files", ...words], async () =>
        answer(status, { error: { code, message: `m ${code}` } }),
      );
      expect(result.code, title).toBe(exit);
      expect(JSON.parse(result.output.stderr), title).toEqual({
        error: { code, message: `m ${code}` },
      });
      expect(result.output.stdout, title).toBe("");
    }
    const strange = await files(["files", "list"], async () =>
      answer(500, { error: { code: "NOT_A_SIMLOCK_CODE", message: "boom" } }),
    );
    expect(strange.code).toBe(1);
    expect(JSON.parse(strange.output.stderr)).toEqual({
      error: { code: "REMOTE_UNREACHABLE", message: `The farm at ${URL} answered 500` },
    });
    const unreachable = await files(["files", "list"], async () => {
      throw new Error("connect ECONNREFUSED");
    });
    expect(unreachable.code).toBe(1);
    expect(JSON.parse(unreachable.output.stderr)).toEqual({
      error: { code: "REMOTE_UNREACHABLE", message: `No answer from ${URL}` },
    });
    let sent = false;
    const cut = await files(
      ["files", "get", "app-debug.apk", "-o", "copy.apk"],
      async () => ({
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("socket hang up"));
            else controller.enqueue(new TextEncoder().encode("apk"));
            sent = true;
          },
        }),
        status: 200,
      }),
      { leavesPartial: true },
    );
    expect(cut.code).toBe(1);
    expect(JSON.parse(cut.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");
    expect(await cut.filesystem.exists("/work/project/copy.apk")).toBe(false);
    expect(await cut.filesystem.exists("/work/project/copy.apk.part")).toBe(false);

    const localFailures: [string, string, Options?][] = [
      ["a folder that does not exist", "out/copy.apk"],
      ["a name taken by a folder", "build"],
      ["a leftover part of another run", "copy.apk", { existing: { "copy.apk.part": "older" } }],
    ];
    for (const [title, output, options] of localFailures) {
      const refused = await files(
        ["files", "get", "app-debug.apk", "-o", output],
        workerRoutes,
        options,
      );
      expect(refused.code, title).toBe(1);
      expect(refused.output.stderr, title).not.toContain("REMOTE_UNREACHABLE");
      expect(refused.output.stderr, title).not.toContain("No answer from");
      if (options?.existing !== undefined) {
        expect(await refused.filesystem.readFile("/work/project/copy.apk.part"), title).toBe(
          "older",
        );
      }
      expect(await refused.filesystem.exists("/work/project/build.part"), title).toBe(false);
    }

    const silent = new FakeClock(0);
    const abortedAfter: boolean[] = [];
    const stalled = await files(
      ["files", "put", "app-debug.apk"],
      async (request) => {
        silent.advance(59_999);
        abortedAfter.push(request.signal.aborted);
        silent.advance(1);
        abortedAfter.push(request.signal.aborted);
        throw new Error("aborted");
      },
      { clock: silent },
    );
    expect(abortedAfter, "after 59.999 s and after 60 s of silence").toEqual([false, true]);
    expect(stalled.code).toBe(1);
    expect(JSON.parse(stalled.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");

    const moving = new FakeClock(0);
    const long = await files(
      ["files", "put", "big.bin"],
      async (request) => {
        const reader = (request.body as ReadableStream<Uint8Array>).getReader();
        let bytes = 0;
        for (let step = await reader.read(); !step.done; step = await reader.read()) {
          bytes += step.value.length;
          moving.advance(30_000);
        }
        abortedAfter.push(request.signal.aborted);
        return answer(201, { name: "big.bin", size: bytes });
      },
      { clock: moving, pieces: 40 },
    );
    expect(abortedAfter.at(-1), "a 20-minute upload with bytes moving").toBe(false);
    expect(long.code).toBe(0);
    expect(JSON.parse(long.output.stdout)).toEqual({ lease: "lse_1", name: "big.bin", size: 40 });
    expect(moving.now()).toBe(1_200_000);

    const slow = new FakeClock(0);
    let pulls = 0;
    const download = await files(
      ["files", "get", "app-debug.apk"],
      async (request) => ({
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            slow.advance(10_000);
            if (request.signal.aborted) controller.error(new Error("aborted"));
            else if (pulls++ === 40) controller.close();
            else controller.enqueue(new Uint8Array([1]));
          },
        }),
        status: 200,
      }),
      { clock: slow },
    );
    expect(download.code, "a 400-second download with bytes moving").toBe(0);
    expect(download.output.stdout).toHaveLength(40);

    const refused: [string, readonly string[], string, Options?][] = [
      ["a missing local file", ["put", "nothing.apk"], "No file nothing.apk"],
      [
        "local mode",
        ["put", "app-debug.apk"],
        "simlock files needs --url or SIMLOCK_URL: on the daemon's machine the lease's folder is a local folder",
        { env: { SIMLOCK_AGENT_ID: "agent-a" } },
      ],
      [
        "no lease of this requester",
        ["put", "app-debug.apk"],
        "No lease is held by agent-a: run `simlock lease` first, or set SIMLOCK_AGENT_ID to the id that holds it",
        { leases: [lease("lse_9", "agent-b")] },
      ],
      [
        "two leases of this requester",
        ["put", "app-debug.apk"],
        "agent-a holds more than one lease (lse_1, lse_2); pass --lease <id> to name the device you mean",
        { leases: [lease("lse_1", "agent-a"), lease("lse_2", "agent-a")] },
      ],
    ];
    for (const [title, words, message, options] of refused) {
      const result = await files(["files", ...words], stored, options);
      expect(result.code, title).toBe(2);
      expect(result.output.stderr, title).toContain(message);
      expect(result.stream.requests, title).toEqual([]);
    }
    const named_lease = await files(["files", "put", "app-debug.apk", "--lease", "lse_9"], stored, {
      leases: [lease("lse_9", "agent-b")],
    });
    expect(named_lease.code).toBe(0);
    expect(named_lease.stream.requests.map(({ url }) => url)).toEqual([
      `${URL}/v1/leases/lse_9/files/app-debug.apk`,
    ]);
  });
});

describe("CLI: simlock files put <folder>", () => {
  it("packs the folder, sends it as one tar to the folder route and prints the reply with its lease and kind", async () => {
    let sentTar = new Uint8Array();
    const result = await files(
      ["files", "put", "MyApp.app"],
      async (request) => {
        sentTar = new Uint8Array(await new Response(request.body).arrayBuffer());
        return answer(201, { kind: "folder", name: "MyApp.app", size: 12 });
      },
      {
        existing: { "MyApp.app/Info.plist": "plist", "MyApp.app/bin/run": "binary" },
        prepare: async (filesystem) => {
          await filesystem.mkdirp("/work/project/MyApp.app/cache");
          // why: a link sorts before the files it comes after in the tar.
          await filesystem.symlink("bin/run", "/work/project/MyApp.app/a-link");
          await filesystem.symlink("../Info.plist", "/work/project/MyApp.app/bin/up");
        },
      },
    );
    expect(result.code).toBe(0);
    expect(result.stream.requests).toEqual([
      { method: "PUT", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/MyApp.app/folder` },
    ]);
    expect(JSON.parse(result.output.stdout)).toEqual({
      kind: "folder",
      lease: "lse_1",
      name: "MyApp.app",
      size: 12,
    });
    const unpacked = new MemoryFilesystem();
    await unpacked.mkdirp("/out");
    await new NodeTreeArchive(unpacked).unpack("/out", new Response(sentTar).body!, {
      links: "refuse",
      strip: 0,
    });
    expect(await unpacked.readFile("/out/Info.plist")).toBe("plist");
    expect(await unpacked.readFile("/out/bin/run")).toBe("binary");
    expect(await unpacked.readdir("/out/cache")).toEqual([]);
    expect(await unpacked.readlink("/out/a-link")).toBe("bin/run");
    expect(await unpacked.readlink("/out/bin/up")).toBe("../Info.plist");
    const names = Buffer.from(sentTar).toString("latin1");
    expect(names.indexOf("a-link")).toBeGreaterThan(names.indexOf("bin/run"));

    const folderUrl = (name: string) => `${URL}/v1/leases/lse_1/files/${name}/folder`;
    const stored = async (request: HttpStreamRequest) => {
      await new Response(request.body).arrayBuffer();
      return answer(201, { kind: "folder", name: "ok", size: 0 });
    };
    const mkdir = (path: string) => async (filesystem: MemoryFilesystem) =>
      filesystem.mkdirp(`/work/project/${path}`);
    const sent: [string, readonly string[], Options | undefined, string][] = [
      ["an empty folder", ["put", "empty"], { prepare: mkdir("empty") }, folderUrl("empty")],
      [
        "a trailing /",
        ["put", "MyApp.app/"],
        { existing: { "MyApp.app/a": "a" } },
        folderUrl("MyApp.app"),
      ],
      [
        "--name",
        ["put", "MyApp.app", "--name", "fixtures"],
        { existing: { "MyApp.app/a": "a" } },
        folderUrl("fixtures"),
      ],
    ];
    for (const [title, words, options, url] of sent) {
      const result = await files(["files", ...words], stored, options);
      expect(result.code, title).toBe(0);
      expect(
        result.stream.requests.map((request) => request.url),
        title,
      ).toEqual([url]);
    }

    const refusedBeforeSending: [string, readonly string[], Options, string][] = [
      [
        "a name a lease cannot hold",
        ["put", "."],
        {},
        ". is not a file name a lease can hold; pass --name",
      ],
      [
        "a name with a space",
        ["put", "my folder"],
        { prepare: mkdir("my folder") },
        "my folder is not a file name a lease can hold; pass --name",
      ],
      [
        "a link that leads out",
        ["put", "bad"],
        {
          prepare: async (fs) => {
            await fs.mkdirp("/work/project/bad");
            await fs.symlink("../outside", "/work/project/bad/l");
          },
        },
        "bad: l is a link whose target the folder cannot keep",
      ],
      [
        "a link with a .. after a name",
        ["put", "bad"],
        {
          prepare: async (fs) => {
            await fs.mkdirp("/work/project/bad/x");
            await fs.symlink("..", "/work/project/bad/x/b");
            await fs.symlink("b/..", "/work/project/bad/x/c");
          },
        },
        "bad: x/c is a link whose target the folder cannot keep",
      ],
      [
        "a \\ in a name",
        ["put", "bad"],
        {
          // why: the in-memory filesystem reads a \\ in a path as a separator, so the name comes from the folder's listing.
          prepare: async (fs) => {
            await fs.mkdirp("/work/project/bad");
            fs.readdir = async () => ["a\\b"];
          },
        },
        "bad: a\\b has a \\ in its name",
      ],
      [
        "a socket",
        ["put", "bad"],
        {
          prepare: async (fs) => {
            await fs.mkdirp("/work/project/bad");
            fs.defineOther("/work/project/bad/s");
          },
        },
        "bad: s is not a file, folder or link",
      ],
    ];
    for (const [title, words, options, message] of refusedBeforeSending) {
      const result = await files(["files", ...words], stored, options);
      expect(result.code, title).toBe(2);
      expect(JSON.parse(result.output.stderr).error.message, title).toBe(message);
      expect(result.stream.requests, title).toEqual([]);
    }

    const refusedByTheFarm = await files(
      ["files", "put", "MyApp.app"],
      async () => answer(413, { error: { code: "LEASE_FILES_FULL", message: "full" } }),
      { existing: { "MyApp.app/a": "a" } },
    );
    expect(refusedByTheFarm.code).toBe(1);
    expect(JSON.parse(refusedByTheFarm.output.stderr).error).toEqual({
      code: "LEASE_FILES_FULL",
      message: "full",
    });

    const silent = new FakeClock(0);
    const stalled = await files(
      ["files", "put", "MyApp.app"],
      async (request) => {
        silent.advance(60_000);
        expect(request.signal.aborted, "after 60 s with no byte").toBe(true);
        throw new Error("aborted");
      },
      { clock: silent, existing: { "MyApp.app/a": "a" } },
    );
    expect(JSON.parse(stalled.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");

    const failing: [string, Options, string][] = [
      [
        "a folder unreadable part way",
        {
          existing: { "MyApp.app/a": "a" },
          prepare: async (fs) => {
            fs.openFile = async () => {
              throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
            };
          },
        },
        "EACCES: denied",
      ],
      [
        "a file that shrinks while it is read",
        {
          existing: { "MyApp.app/a": "abc" },
          prepare: async (fs) => {
            const opened = fs.openFile.bind(fs);
            fs.openFile = async (path) => ({ ...(await opened(path)), size: 9 });
          },
        },
        "MyApp.app: a changed while it was read",
      ],
    ];
    for (const [title, options, message] of failing) {
      const result = await files(["files", "put", "MyApp.app"], stored, options);
      expect(result.code, title).toBe(1);
      expect(JSON.parse(result.output.stderr).error.message, title).toBe(message);
    }
  });
});

describe("CLI: simlock files get <folder>", () => {
  const folderUrl = `${URL}/v1/leases/lse_1/files/MyApp.app`;
  const entries: readonly TarFixtureEntry[] = [
    { content: "plist", name: "Info.plist" },
    { name: "bin", type: "directory" },
    { content: "binary", mode: 0o755, name: "bin/run" },
    { linkname: "Info.plist", name: "alias", type: "symlink" },
  ];
  // why: the file route answers a folder's name with NOT_A_FILE, and the folder route with its tar.
  const serving =
    (tar: BodyInit | ReadableStream<Uint8Array>) =>
    async (request: HttpStreamRequest): Promise<HttpStreamAnswer> =>
      request.url.endsWith("/folder")
        ? { body: new Response(tar).body as ReadableStream<Uint8Array>, status: 200 }
        : answer(409, {
            error: { code: "NOT_A_FILE", message: "MyApp.app is a folder, not a file" },
          });

  it("writes the folder at -o or ./<name> whole or not at all, and leaves out a link this machine cannot create", async () => {
    const byDefault = await files(["files", "get", "MyApp.app"], serving(tarOf(entries)));
    const named = await files(["files", "get", "MyApp.app", "-o", "copy"], serving(tarOf(entries)));
    const noLink = await files(
      ["files", "get", "MyApp.app", "-o", "copy"],
      serving(tarOf(entries)),
      {
        prepare: async (filesystem) => {
          filesystem.defineFailure("/work/project/copy.part/alias", "EPERM");
        },
      },
    );
    const taken = await files(
      ["files", "get", "MyApp.app", "-o", "build"],
      serving(tarOf(entries)),
    );
    const takenByDefault = await files(["files", "get", "MyApp.app"], serving(tarOf(entries)), {
      existing: { "MyApp.app/old": "old" },
    });
    const leftover = await files(
      ["files", "get", "MyApp.app", "-o", "copy"],
      serving(tarOf(entries)),
      {
        existing: { "copy.part/older": "older" },
      },
    );
    let sent = false;
    const cut = await files(
      ["files", "get", "MyApp.app", "-o", "copy"],
      serving(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("socket hang up"));
            else controller.enqueue(tarOf(entries).subarray(0, 700));
            sent = true;
          },
        }),
      ),
    );
    const refused = await files(
      ["files", "get", "MyApp.app", "-o", "copy"],
      serving(
        tarOf([
          { content: "x", name: "ok" },
          { content: "y", name: "../escape" },
        ]),
      ),
    );

    for (const result of [byDefault, named]) {
      expect(result.code).toBe(0);
      expect(result.output.stdout).toBe("");
    }
    expect(byDefault.stream.requests.map(({ url }) => url)).toEqual([
      folderUrl,
      `${folderUrl}/folder`,
    ]);
    for (const [result, path] of [
      [byDefault, "/work/project/MyApp.app"],
      [named, "/work/project/copy"],
    ] as const) {
      expect(await result.filesystem.readFile(`${path}/Info.plist`)).toBe("plist");
      expect(await result.filesystem.readFile(`${path}/bin/run`)).toBe("binary");
      expect(await result.filesystem.readlink(`${path}/alias`)).toBe("Info.plist");
      expect(await result.filesystem.exists(`${path}.part`)).toBe(false);
    }
    expect(noLink.code).toBe(0);
    expect(await noLink.filesystem.readdir("/work/project/copy")).toEqual(["Info.plist", "bin"]);
    for (const result of [taken, takenByDefault]) {
      expect(result.code).toBe(2);
      expect(result.stream.requests.map(({ url }) => url)).toEqual([folderUrl]);
    }
    expect(JSON.parse(taken.output.stderr)).toEqual({
      error: { code: "USAGE", message: "build exists; name a folder that does not exist with -o" },
    });
    expect(JSON.parse(takenByDefault.output.stderr).error.message).toBe(
      "MyApp.app exists; name a folder that does not exist with -o",
    );
    expect(leftover.code).toBe(1);
    expect(leftover.output.stderr).not.toContain("REMOTE_UNREACHABLE");
    expect(await leftover.filesystem.readFile("/work/project/copy.part/older")).toBe("older");
    expect(await leftover.filesystem.exists("/work/project/copy")).toBe(false);
    const garbled = await files(
      ["files", "get", "MyApp.app", "-o", "copy"],
      serving(new TextEncoder().encode("this is not a tar".repeat(100))),
    );

    for (const result of [cut, refused, garbled]) {
      expect(result.code).toBe(1);
      expect(JSON.parse(result.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");
      expect(await result.filesystem.exists("/work/project/copy")).toBe(false);
      expect(await result.filesystem.exists("/work/project/copy.part")).toBe(false);
    }
    expect(JSON.parse(refused.output.stderr).error.message).toContain("../escape");
    expect(JSON.parse(garbled.output.stderr).error.message).toContain(
      "sent a folder this machine cannot take",
    );
  });
});

describe("CLI: a remote simctl or adb that fails after naming a path on this machine", () => {
  async function passthrough(
    argv: readonly string[],
    exitCode: number,
    where: "farm" | "local" | "local gateway" = "farm",
  ) {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/work/project/MyApp.app");
    await filesystem.writeFileAtomic("/work/project/app.apk", "apk-bytes");
    await filesystem.writeFileAtomic("/work/project/other.apk", "apk-bytes");
    const farm = new FakeFarm({
      "device.exec": () => ({ exitCode }),
      "lease.list": () => ({ leases: [lease("lse_1", "agent-a")] }),
    });
    const output = outputCapture(
      realCliEnvironmentPorts(filesystem),
      where === "farm" ? AGENT_A : { SIMLOCK_ADMIN_TOKEN: "admin", SIMLOCK_AGENT_ID: "agent-a" },
    );
    const code = await runCli(
      argv,
      output.environmentWith({
        connectAdmin: async (resolveCredential) => {
          await resolveCredential();
          return where === "local gateway"
            ? fakeClient({
                exec: async () => ({ exitCode }),
                getStatus: async () => ({
                  ...(await fakeClient().getStatus()),
                  daemon: { ...(await fakeClient().getStatus()).daemon, mode: "gateway" },
                }),
                listLeases: async () => ({ leases: [lease("lse_1", "agent-a")] }),
              })
            : fakeClient();
        },
        runPassthrough: async () => exitCode,
        webSocket: farm,
      }),
    );
    return { code, stderr: output.stderr };
  }

  const fileHint = (path: string, command = `simlock files put ${path}`) =>
    `${JSON.stringify({ notice: `${path} is on this machine, but the command ran on the worker; upload it with \`${command}\` and name it by its file name` })}\n`;

  it("prints one hint for the first argument that names a path here, keeps the tool's exit code, and prints none on success, for no such path, or in local mode", async () => {
    const cases: [
      string,
      readonly string[],
      number,
      string,
      ("farm" | "local" | "local gateway")?,
    ][] = [
      ["a local file", ["adb", "install", "./app.apk"], 1, fileHint("./app.apk")],
      [
        "a local folder",
        ["simctl", "install", "booted", "./MyApp.app"],
        1,
        fileHint("./MyApp.app"),
      ],
      [
        "the farm and the lease as flags",
        ["--url", URL, "adb", "--lease", "lse_1", "install", "app.apk"],
        1,
        fileHint("app.apk", `simlock --url ${URL} files put app.apk --lease lse_1`),
      ],
      ["exit 0", ["simctl", "install", "booted", "./MyApp.app"], 0, ""],
      ["no such local path", ["adb", "install", "missing.apk"], 1, ""],
      [
        "two local paths",
        ["adb", "install-multiple", "app.apk", "other.apk"],
        1,
        fileHint("app.apk"),
      ],
      ["local mode", ["adb", "install", "app.apk"], 1, "", "local"],
      [
        "a gateway on this machine, with no --url",
        ["adb", "install", "app.apk"],
        1,
        "",
        "local gateway",
      ],
    ];
    for (const [title, argv, exitCode, hint, where] of cases) {
      const result = await passthrough(argv, exitCode, where);
      expect(result.code, title).toBe(exitCode);
      expect(result.stderr, title).toBe(hint);
    }
  });
});

describe("CLI: simlock files push", () => {
  it("prints the reply of a push, waits 360 s for it, and refuses a missing option or a name no lease holds before it sends anything", async () => {
    const sent: { url: string; type: string | undefined; body: string }[] = [];
    const pushed = await files(
      ["files", "push", "fixtures", "--app", "com.acme.app", "--to", "Documents/"],
      async (request) => {
        sent.push({
          body: await drain(request),
          type: request.contentType,
          url: request.url,
        });
        return answer(200, { app: "com.acme.app", name: "fixtures", to: "Documents" });
      },
    );
    expect(pushed.code).toBe(0);
    expect(pushed.stream.requests).toEqual([
      { method: "POST", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/fixtures/push` },
    ]);
    expect(sent).toEqual([
      {
        body: JSON.stringify({ app: "com.acme.app", to: "Documents/" }),
        type: "application/json",
        url: `${URL}/v1/leases/lse_1/files/fixtures/push`,
      },
    ]);
    expect(JSON.parse(pushed.output.stdout)).toEqual({
      app: "com.acme.app",
      lease: "lse_1",
      name: "fixtures",
      to: "Documents",
    });

    const slow = new FakeClock(0);
    const late = await files(
      ["files", "push", "fixtures", "--app", "a", "--to", "d"],
      async () => {
        slow.advance(200_000);
        return answer(200, { app: "a", name: "fixtures", to: "d" });
      },
      { clock: slow },
    );
    expect(late.code).toBe(0);

    const silent = new FakeClock(0);
    const abortedAfter: boolean[] = [];
    const none = await files(
      ["files", "push", "fixtures", "--app", "a", "--to", "d"],
      async (request) => {
        silent.advance(359_999);
        abortedAfter.push(request.signal.aborted);
        silent.advance(1);
        abortedAfter.push(request.signal.aborted);
        throw new Error("aborted");
      },
      { clock: silent },
    );
    expect(abortedAfter, "after 359.999 s and after 360 s").toEqual([false, true]);
    expect(none.code).toBe(1);
    expect(JSON.parse(none.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");

    const refusedBeforeSending: [string, readonly string[], string][] = [
      ["no --app", ["fixtures", "--to", "d"], "--app"],
      ["no --to", ["fixtures", "--app", "a"], "--to"],
      [
        "a name no lease holds",
        ["my folder", "--app", "a", "--to", "d"],
        "my folder is not a file name a lease can hold",
      ],
    ];
    for (const [title, words, message] of refusedBeforeSending) {
      const refused = await files(["files", "push", ...words]);
      expect(refused.code, title).toBe(2);
      expect(refused.output.stderr, title).toContain(message);
      expect(refused.stream.requests, title).toEqual([]);
    }

    const failures: [string, number, string, number][] = [
      ["BAD_REQUEST", 400, "BAD_REQUEST", 2],
      ["UNKNOWN_APP", 404, "UNKNOWN_APP", 1],
      ["APP_FILES_UNSUPPORTED", 409, "APP_FILES_UNSUPPORTED", 1],
      ["APP_FILES_FAILED", 502, "APP_FILES_FAILED", 1],
      ["UNKNOWN_FILE", 404, "UNKNOWN_FILE", 1],
    ];
    for (const [title, status, code, exit] of failures) {
      const result = await files(
        ["files", "push", "fixtures", "--app", "a", "--to", "d"],
        async () => answer(status, { error: { code, message: `m ${code}` } }),
      );
      expect(result.code, title).toBe(exit);
      expect(JSON.parse(result.output.stderr), title).toEqual({
        error: { code, message: `m ${code}` },
      });
    }
  });
});

describe("CLI: simlock files pull", () => {
  it("stores a path of an app under its last part or --name, prints the reply, waits 360 s for it, and refuses a last part no lease holds and a missing --app before it sends anything, and exits 2 for BAD_REQUEST and 1 for every other error", async () => {
    const sent: { url: string; type: string | undefined; body: string }[] = [];
    const cases: [string, readonly string[], string, string][] = [
      ["a file", ["files/a.txt"], "a.txt", "files/a.txt"],
      ["a folder with a slash at its end", ["Documents/"], "Documents", "Documents/"],
      ["--name", ["Documents", "--name", "mine"], "mine", "Documents"],
    ];
    for (const [title, words, name, from] of cases) {
      sent.length = 0;
      const pulled = await files(
        ["files", "pull", ...words, "--app", "com.acme.app"],
        async (request) => {
          sent.push({ body: await drain(request), type: request.contentType, url: request.url });
          return answer(201, { kind: "file", name, size: 5 });
        },
      );
      expect(pulled.code, title).toBe(0);
      expect(pulled.stream.requests, title).toEqual([
        { method: "POST", token: "slk_t", url: `${URL}/v1/leases/lse_1/files/${name}/pull` },
      ]);
      expect(sent, title).toEqual([
        {
          body: JSON.stringify({ app: "com.acme.app", from }),
          type: "application/json",
          url: `${URL}/v1/leases/lse_1/files/${name}/pull`,
        },
      ]);
      expect(JSON.parse(pulled.output.stdout), title).toEqual({
        kind: "file",
        lease: "lse_1",
        name,
        size: 5,
      });
    }

    const silent = new FakeClock(0);
    const abortedAfter: boolean[] = [];
    const none = await files(
      ["files", "pull", "a.txt", "--app", "a"],
      async (request) => {
        silent.advance(359_999);
        abortedAfter.push(request.signal.aborted);
        silent.advance(1);
        abortedAfter.push(request.signal.aborted);
        throw new Error("aborted");
      },
      { clock: silent },
    );
    expect(abortedAfter, "after 359.999 s and after 360 s").toEqual([false, true]);
    expect(none.code).toBe(1);
    expect(JSON.parse(none.output.stderr).error.code).toBe("REMOTE_UNREACHABLE");

    const refusedBeforeSending: [string, readonly string[], string][] = [
      ["no --app", ["a.txt"], "--app"],
      [
        "a last part no lease holds",
        ["Documents/my file.txt", "--app", "a"],
        "my file.txt is not a file name a lease can hold; pass --name",
      ],
    ];
    for (const [title, words, message] of refusedBeforeSending) {
      const refused = await files(["files", "pull", ...words]);
      expect(refused.code, title).toBe(2);
      expect(refused.output.stderr, title).toContain(message);
      expect(refused.stream.requests, title).toEqual([]);
    }

    const failures: [string, number, number][] = [
      ["BAD_REQUEST", 400, 2],
      ["UNKNOWN_APP", 404, 1],
      ["UNKNOWN_FILE", 404, 1],
      ["FILE_TOO_LARGE", 413, 1],
      ["APP_FILES_FAILED", 502, 1],
    ];
    for (const [code, status, exit] of failures) {
      const result = await files(["files", "pull", "a.txt", "--app", "a"], async () =>
        answer(status, { error: { code, message: `m ${code}` } }),
      );
      expect(result.code, code).toBe(exit);
      expect(JSON.parse(result.output.stderr), code).toEqual({
        error: { code, message: `m ${code}` },
      });
    }
  });
});
