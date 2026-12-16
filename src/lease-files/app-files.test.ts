import { basename, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem, NodeTreeArchive } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { tarOf } from "../test-support/tar.js";
import {
  createLeaseFiles,
  LeaseFilesError,
  type LeaseAppFiles,
  type LeaseFilesLimits,
} from "./index.js";

const identity = {
  ambient: false,
  name: "agent",
  principal: "agent-1",
  role: "agent",
  via: "token",
} as const;
const grant = { grantedAt: 1, id: "ci", platform: "ios" } as const;
const lease = { deviceId: "dev-1", id: "ci" };

interface Handed {
  readonly app: string;
  readonly to: string;
  readonly archive: string;
  readonly mode: number | undefined;
  readonly tree: MemoryFilesystem;
}

interface RigOptions {
  readonly appFiles?: false | { readonly supports: boolean };
  readonly clock?: FakeClock;
  readonly filesystem?: MemoryFilesystem;
  readonly threshold?: number;
  /** why: what the driver does once it holds the archive: wait, or refuse. */
  readonly driver?: (signal: AbortSignal) => Promise<void>;
  /** why: the tars the app's container answers a pull with, by the path asked for; a path not in it is not there. */
  readonly limits?: LeaseFilesLimits;
  /** why: copies that run at once on one lease name their archives apart; a test that looks for one name leaves this off. */
  readonly distinctIds?: boolean;
  readonly container?: Readonly<Record<string, Uint8Array<ArrayBuffer>>>;
}

class SwitchableDiskFilesystem extends MemoryFilesystem {
  free = Number.MAX_SAFE_INTEGER;
  override diskFree(): Promise<number> {
    return Promise.resolve(this.free);
  }
}

// why: a file that a command shortens after the folder was listed is a fault the in-memory filesystem cannot make.
class ShrinkingFilesystem extends MemoryFilesystem {
  override async openFile(path: string) {
    const file = await super.openFile(path);
    return basename(path) === "shrinking.bin" ? { ...file, size: file.size + 5 } : file;
  }
}

// why: the lease ends between the unpacking and the rename, a moment no driver or timer reaches from outside.
class EndingFilesystem extends MemoryFilesystem {
  whenUnpacked: () => void = () => undefined;
  override async lstat(path: string) {
    if (path.replaceAll("\\", "/").includes("/.upload-fixed/")) this.whenUnpacked();
    return super.lstat(path);
  }
}

function rig(options: RigOptions = {}) {
  const filesystem = options.filesystem ?? new MemoryFilesystem();
  const clock = options.clock ?? new FakeClock(1_000);
  const handed: Handed[] = [];
  let ids = 0;
  // why: the archive is read while the driver holds it, because it is removed once the push ends.
  const appFiles: LeaseAppFiles = {
    supports: () =>
      options.appFiles === undefined
        ? true
        : options.appFiles !== false && options.appFiles.supports,
    read: async (_grant, request, signal) => {
      const served = options.container?.[request.from];
      if (served === undefined) {
        throw new LeaseFilesError("UNKNOWN_FILE", `No ${request.from} in ${request.app}`, {
          name: request.from,
        });
      }
      request.onBytes(served.byteLength);
      await filesystem.writeFileStream(request.archive, new Blob([served]).stream(), {
        mode: 0o600,
      });
      await options.driver?.(signal);
    },
    write: async (_grant, request, signal) => {
      const file = await filesystem.openFile(request.archive);
      const tree = new MemoryFilesystem();
      await tree.mkdirp("/out");
      await new NodeTreeArchive(tree).unpack("/out", file.read(), { links: "refuse", strip: 0 });
      await file.close();
      handed.push({ ...request, mode: (await filesystem.stat(request.archive)).mode, tree });
      await options.driver?.(signal);
    },
  };
  const files = createLeaseFiles({
    ...(options.appFiles === false ? {} : { appFiles }),
    archive: new NodeTreeArchive(filesystem),
    clock,
    dataDirectory: "/data",
    diskPressureThreshold: () => options.threshold ?? 0,
    filesystem,
    findGrant: (id) => ({ ...grant, id }),
    idGenerator: {
      generate: () => (options.distinctIds === true ? `id-${String(ids++)}` : "fixed"),
    },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    logger: new NoopLogger(),
  });
  const putFolder = (name: string, body: BodyInit) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/folder`, { body, method: "PUT" }),
      identity,
      lease,
      name,
      "folder",
    );
  const push = (name: string, body: unknown, signal?: AbortSignal) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/push`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
        ...(signal === undefined ? {} : { signal }),
      }),
      identity,
      lease,
      name,
      "push",
    );
  const pull = (name: string, body: unknown) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/pull`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      identity,
      lease,
      name,
      "pull",
    );
  const putFile = (name: string, body: string) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}`, { body, method: "PUT" }),
      identity,
      lease,
      name,
      "file",
    );
  const left = async () =>
    (await filesystem.readdir(await files.folderOf(grant))).filter((entry) =>
      entry.startsWith(".upload-"),
    );
  return { clock, files, filesystem, handed, left, pull, push, putFile, putFolder };
}

describe("a push from a lease's files", () => {
  it("hands the driver an archive of the stored folder's contents, answers 200 with the name, app and path, and leaves no archive", async () => {
    const { files, filesystem, handed, push, putFolder } = rig();
    await putFolder(
      "fixtures",
      tarOf([
        { content: "A", name: "a.txt" },
        { content: "B", name: "sub/b.txt" },
      ]),
    );

    const answer = await push("fixtures", { app: "com.acme.app", to: "Documents" });

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ app: "com.acme.app", name: "fixtures", to: "Documents" });
    expect(handed).toHaveLength(1);
    expect(handed[0]?.app).toBe("com.acme.app");
    expect(handed[0]?.to).toBe("Documents");
    expect(handed[0]?.mode).toBe(0o600);
    expect((await handed[0]?.tree.readdir("/out"))?.sort()).toEqual(["a.txt", "sub"]);
    expect(await handed[0]?.tree.readFile("/out/a.txt")).toBe("A");
    expect(await handed[0]?.tree.readFile("/out/sub/b.txt")).toBe("B");
    const folder = await files.folderOf(grant);
    expect(
      (await filesystem.readdir(folder)).filter((entry) => entry.startsWith(".upload-")),
    ).toEqual([]);
  });
});

describe("a push's refusals", () => {
  it("answers each bad input before the driver is called, accepts a body, a path and an app id at their bounds, and answers a path with a trailing slash as the path without it", async () => {
    const { filesystem, files, handed, push, putFolder } = rig();
    await putFolder("fixtures", tarOf([{ content: "A", name: "a.txt" }]));

    const padded = (length: number) => '{"app":"a","to":"d"}'.padEnd(length);
    for (const [body, echoed] of [
      [{ app: "com.acme.app", to: "Documents/" }, "Documents"],
      [{ app: "com.acme.app", to: "." }, "."],
      [{ app: "com.acme.app", to: "it's/ä" }, "it's/ä"],
      [{ app: "com.acme.app", to: "d".repeat(1024) }, "d".repeat(1024)],
      [{ app: "a".repeat(255), to: "d" }, "d"],
      [padded(16 * 1024), "d"],
    ] as const) {
      const accepted = await push("fixtures", body);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ name: "fixtures", to: echoed });
    }
    const acceptedCalls = handed.length;
    expect(acceptedCalls).toBe(6);

    const pathRefusal = (to: string) => `${to} is not a path inside the app's container`;
    const bodyRefusal = "The body must be JSON with app and to";
    const refused: readonly [string, unknown, number, string, string][] = [
      ["absolute path", { app: "a", to: "/tmp/x" }, 400, "BAD_REQUEST", pathRefusal("/tmp/x")],
      ["parent step", { app: "a", to: "../x" }, 400, "BAD_REQUEST", pathRefusal("../x")],
      ["inner parent step", { app: "a", to: "a/../b" }, 400, "BAD_REQUEST", pathRefusal("a/../b")],
      [
        "inner current-folder step",
        { app: "a", to: "a/./b" },
        400,
        "BAD_REQUEST",
        pathRefusal("a/./b"),
      ],
      [
        "leading current-folder step",
        { app: "a", to: "./a" },
        400,
        "BAD_REQUEST",
        pathRefusal("./a"),
      ],
      ["empty step", { app: "a", to: "a//b" }, 400, "BAD_REQUEST", pathRefusal("a//b")],
      ["empty path", { app: "a", to: "" }, 400, "BAD_REQUEST", pathRefusal("")],
      ["control character", { app: "a", to: "a\nb" }, 400, "BAD_REQUEST", pathRefusal("a\nb")],
      [
        "C1 control character",
        { app: "a", to: "a\u0085b" },
        400,
        "BAD_REQUEST",
        pathRefusal("a\u0085b"),
      ],
      [
        "path over 1024 characters",
        { app: "a", to: "d".repeat(1025) },
        400,
        "BAD_REQUEST",
        pathRefusal("d".repeat(1025)),
      ],
      [
        "app with a space",
        { app: "my app", to: "d" },
        400,
        "BAD_REQUEST",
        "my app is not an app id",
      ],
      [
        "app starting with a dash",
        { app: "-x", to: "d" },
        400,
        "BAD_REQUEST",
        "-x is not an app id",
      ],
      [
        "app over 255 characters",
        { app: "a".repeat(256), to: "d" },
        400,
        "BAD_REQUEST",
        `${"a".repeat(256)} is not an app id`,
      ],
      ["body that is no JSON", "not json", 400, "BAD_REQUEST", bodyRefusal],
      ["body that is null", "null", 400, "BAD_REQUEST", bodyRefusal],
      ["body one byte over 16 KiB", padded(16 * 1024 + 1), 400, "BAD_REQUEST", bodyRefusal],
      ["body without to", { app: "a" }, 400, "BAD_REQUEST", bodyRefusal],
      ["body with a number for app", { app: 1, to: "d" }, 400, "BAD_REQUEST", bodyRefusal],
      [
        "body over 16 KiB",
        { app: "a", extra: "x".repeat(16 * 1024), to: "d" },
        400,
        "BAD_REQUEST",
        bodyRefusal,
      ],
    ];
    for (const [title, body, status, code, message] of refused) {
      const answer = await push("fixtures", body);
      expect([title, answer.status, await answer.json()]).toEqual([
        title,
        status,
        { error: { code, message } },
      ]);
    }
    expect(handed).toHaveLength(acceptedCalls);

    const unknown = await push("nope", { app: "a", to: "d" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: { code: "UNKNOWN_FILE", message: "No file nope in this lease", name: "nope" },
    });
    expect((await filesystem.readdir(await files.folderOf(grant))).sort()).toEqual(["fixtures"]);
  });
});

describe("a push's archive", () => {
  it("is a file under its own name, a folder's contents with an empty folder as itself, and nothing for an empty folder or a link that leads out", async () => {
    const { files, filesystem, handed, push, putFile, putFolder } = rig();
    await putFile("seed.db", "DB");
    await putFolder("empty", tarOf([]));
    await putFolder(
      "mixed",
      tarOf([
        { content: "A", name: "a.txt" },
        { name: "hollow", type: "directory" },
      ]),
    );
    await filesystem.symlink("/etc", `${await files.folderOf(grant)}/mixed/escape`);

    for (const name of ["seed.db", "empty", "mixed"]) {
      expect((await push(name, { app: "a", to: "d" })).status).toBe(200);
    }

    const [file, empty, mixed] = handed;
    expect(await file?.tree.readdir("/out")).toEqual(["seed.db"]);
    expect(await file?.tree.readFile("/out/seed.db")).toBe("DB");
    expect(await empty?.tree.readdir("/out")).toEqual([]);
    expect((await mixed?.tree.readdir("/out"))?.sort()).toEqual(["a.txt", "hollow"]);
    expect(await mixed?.tree.readdir("/out/hollow")).toEqual([]);
  });

  it("is refused as APP_FILES_FAILED for a file that shrinks while it is archived and as INSUFFICIENT_DISK_SPACE for a short disk, and is removed after these and after the driver's refusal", async () => {
    const shrinking = rig({ filesystem: new ShrinkingFilesystem() });
    await shrinking.putFile("shrinking.bin", "bytes");
    const shrunk = await shrinking.push("shrinking.bin", { app: "com.acme.app", to: "d" });
    expect(shrunk.status).toBe(502);
    expect(await shrunk.json()).toEqual({
      error: {
        app: "com.acme.app",
        code: "APP_FILES_FAILED",
        message: "Copying into com.acme.app failed: shrinking.bin changed while it was read",
      },
    });
    expect(shrinking.handed).toEqual([]);
    expect(await shrinking.left()).toEqual([]);

    const disk = new SwitchableDiskFilesystem();
    const low = rig({ filesystem: disk, threshold: 1_000 });
    await low.putFile("seed.db", "DB");
    const accepted = await low.push("seed.db", { app: "a", to: "d" });
    expect(accepted.status).toBe(200);
    disk.free = 999;
    const short = await low.push("seed.db", { app: "a", to: "d" });
    expect(short.status).toBe(422);
    expect(await short.json()).toMatchObject({ error: { code: "INSUFFICIENT_DISK_SPACE" } });
    expect(low.handed).toHaveLength(1);
    expect(await low.left()).toEqual([]);

    const refusing = rig({
      driver: () =>
        Promise.reject(
          new LeaseFilesError(
            "UNKNOWN_APP",
            "com.acme.nope is not installed on the leased device",
            {
              app: "com.acme.nope",
            },
          ),
        ),
    });
    await refusing.putFile("seed.db", "DB");
    const unknown = await refusing.push("seed.db", { app: "com.acme.nope", to: "d" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: {
        app: "com.acme.nope",
        code: "UNKNOWN_APP",
        message: "com.acme.nope is not installed on the leased device",
      },
    });
    expect(refusing.handed).toHaveLength(1);
    expect(await refusing.left()).toEqual([]);
  });
});

// why: a driver that holds the archive until the test lets it go, and that ends at once when its signal is aborted only if `obeys`.
function heldDriver(obeys: boolean, failsAfterRelease = false) {
  const seen: { signal?: AbortSignal } = {};
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    driver: (signal: AbortSignal) => {
      seen.signal = signal;
      if (obeys) {
        signal.addEventListener("abort", () => release());
      }
      return gate.then(() => {
        if (obeys && signal.aborted) throw signal.reason;
        if (failsAfterRelease) throw new Error("the copy failed after the answer");
      });
    },
    release: () => release(),
    seen,
  };
}

const ENDED = {
  deviceId: "dev-1",
  grantedAt: 1,
  leaseId: "ci",
  ownerId: "agent-1",
  platform: "ios",
  reason: "explicit",
} as const;

describe("a push's lifetime", () => {
  it("answers after 300 s though the driver has not returned, runs on when the caller goes away, and ends with the lease, which waits for a driver that does not stop", async () => {
    const slow = heldDriver(false, true);
    const timing = rig({ driver: slow.driver });
    await timing.putFile("seed.db", "DB");
    const timed = timing.push("seed.db", { app: "com.acme.app", to: "d" });
    const timedState = promiseState(timed);
    await vi.waitFor(() => expect(timing.handed).toHaveLength(1));
    timing.clock.advance(299_999);
    await vi.waitFor(() => expect(slow.seen.signal?.aborted).toBe(false));
    expect(timedState.state).toBe("pending");
    timing.clock.advance(1);
    await vi.waitFor(() => expect(timedState.state).toBe("fulfilled"));
    const late = await timed;
    expect(late.status).toBe(502);
    expect(await late.json()).toEqual({
      error: {
        app: "com.acme.app",
        code: "APP_FILES_FAILED",
        message: "Copying into com.acme.app did not finish in 300 s",
      },
    });
    expect(slow.seen.signal?.aborted).toBe(true);
    expect(await timing.left()).toEqual([".upload-fixed.tar"]);
    slow.release();
    await vi.waitFor(async () => expect(await timing.left()).toEqual([]));

    const away = heldDriver(false);
    const leaving = rig({ driver: away.driver });
    await leaving.putFile("seed.db", "DB");
    const caller = new AbortController();
    const answered = leaving.push("seed.db", { app: "a", to: "d" }, caller.signal);
    await vi.waitFor(() => expect(leaving.handed).toHaveLength(1));
    caller.abort();
    expect(away.seen.signal?.aborted).toBe(false);
    away.release();
    expect((await answered).status).toBe(200);
    expect(await leaving.left()).toEqual([]);
    leaving.clock.advance(300_000);
    expect(away.seen.signal?.aborted).toBe(false);

    const ending = heldDriver(true);
    const ended = rig({ driver: ending.driver });
    await ended.putFile("seed.db", "DB");
    const running = ended.push("seed.db", { app: "a", to: "d" });
    await vi.waitFor(() => expect(ended.handed).toHaveLength(1));
    const leaseEnd = ended.files.leaseEnd.leaseEnded(ENDED, new AbortController().signal);
    const runningState = promiseState(running);
    await vi.waitFor(() => expect(runningState.state).toBe("fulfilled"));
    const refused = await running;
    await leaseEnd;
    expect(ending.seen.signal?.aborted).toBe(true);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: { code: "UNKNOWN_LEASE" } });

    const stubborn = heldDriver(false);
    const waiting = rig({ driver: stubborn.driver });
    await waiting.putFile("seed.db", "DB");
    const copying = waiting.push("seed.db", { app: "a", to: "d" });
    await vi.waitFor(() => expect(waiting.handed).toHaveLength(1));
    const waited = promiseState(
      waiting.files.leaseEnd.leaseEnded(ENDED, new AbortController().signal),
    );
    await vi.waitFor(() => expect(stubborn.seen.signal?.aborted).toBe(true));
    // why: a lease end that did not wait for the copy would finish within the memory filesystem's microtasks, which one turn of the event loop drains.
    await new Promise((resolve) => setImmediate(resolve));
    expect(waited.state).toBe("pending");
    stubborn.release();
    await vi.waitFor(() => expect(waited.state).toBe("fulfilled"));
    await copying;
  });
});

describe("a pull into a lease's files", () => {
  it("stores a file or a folder of the app's container under the name, answers 201 with its kind and size, replaces what held the name, leaves out what leads out of the folder or that no tar may hold, keeps a link that stays inside it, and leaves no archive", async () => {
    const { files, filesystem, left, pull } = rig({
      container: {
        "Documents/a.txt": tarOf([{ content: "hello", name: "a.txt" }]),
        Empty: tarOf([{ name: "Empty", type: "directory" }]),
        Library: tarOf([
          { content: "AB", name: "Library/x.txt" },
          { content: "C", name: "Library/sub/y.txt" },
          { linkname: "../../outside", name: "Library/out", type: "symlink" },
          { linkname: "../next-to-library", name: "Library/near", type: "symlink" },
          { linkname: "../x.txt", name: "Library/sub/in", type: "symlink" },
          { content: "Z", name: "Library/a\\b" },
          { linkname: "x.txt", name: "Library/hard", type: "hardlink" },
          { name: "Library/pipe", type: "fifo" },
        ]),
      },
    });
    const body = (from: string) => ({ app: "com.acme.app", from });
    const stored = async (name: string) => join(await files.folderOf(grant), name);

    const file = await pull("got", body("Documents/a.txt"));
    expect([file.status, await file.json()]).toEqual([201, { kind: "file", name: "got", size: 5 }]);
    expect(await filesystem.readFile(await stored("got"))).toBe("hello");

    const folder = await pull("got", body("Library"));
    expect([folder.status, await folder.json()]).toEqual([
      201,
      { kind: "folder", name: "got", size: 3 },
    ]);
    expect((await filesystem.readdir(await stored("got"))).sort()).toEqual(["sub", "x.txt"]);
    expect(await filesystem.readlink(join(await stored("got"), "sub", "in"))).toBe("../x.txt");
    expect(await filesystem.readFile(join(await stored("got"), "sub", "y.txt"))).toBe("C");

    const empty = await pull("nothing", body("Empty"));
    expect([empty.status, await empty.json()]).toEqual([
      201,
      { kind: "folder", name: "nothing", size: 0 },
    ]);
    expect(await filesystem.readdir(await stored("nothing"))).toEqual([]);
    expect(await left()).toEqual([]);
  });

  it.each([
    // why: a worker built with no appFiles driver has no copy into apps; one whose driver answers false for this lease's device cannot take one.
    ["no copy into apps", false as const],
    ["the device cannot take one", { supports: false } as const],
  ])(
    "answers APP_FILES_UNSUPPORTED to a push or a pull when the worker has %s",
    async (_case, appFiles) => {
      const { handed, pull, push, putFolder } = rig({
        appFiles,
        container: { x: tarOf([{ content: "A", name: "x" }]) },
      });
      await putFolder("fixtures", tarOf([{ content: "A", name: "a.txt" }]));

      const answer = await push("fixtures", { app: "a", to: "d" });
      const pulled = await pull("got", { app: "a", from: "x" });

      expect(answer.status).toBe(409);
      expect(await answer.json()).toEqual({
        error: {
          code: "APP_FILES_UNSUPPORTED",
          message: "App files need an iOS simulator, an Android emulator or an Android phone",
        },
      });
      expect(pulled.status).toBe(409);
      expect(await pulled.json()).toEqual({
        error: {
          code: "APP_FILES_UNSUPPORTED",
          message: "App files need an iOS simulator, an Android emulator or an Android phone",
        },
      });
      expect(handed).toEqual([]);
    },
  );
});

describe("a pull's refusals", () => {
  it("stores nothing for an archive cut inside an entry, a path that is not there, a file over the limit, a full lease, a lease the running pulls fill, a short disk, a name another pull holds, `.` and a bad body, and leaves no archive", async () => {
    const whole = tarOf([{ content: "x".repeat(600), name: "a.txt" }]);
    const container = {
      "Documents/a.txt": whole,
      Big: tarOf([{ content: "y".repeat(1000), name: "Big" }]),
      Cut: whole.subarray(0, 700),
      Linked: tarOf([{ linkname: "Small", name: "Linked", type: "symlink" }]),
      Pipe: tarOf([{ name: "Pipe", type: "fifo" }]),
      "._meta": tarOf([{ content: "m", name: "._meta" }]),
      "a\\b": tarOf([{ content: "b", name: "a\\b" }]),
      Small: tarOf([{ content: "s", name: "Small" }]),
    };
    const limits = { fileBytes: 2_500, leaseBytes: 4_000, silenceMs: 330_000 };
    const disk = new SwitchableDiskFilesystem();
    const held = heldDriver(true);
    let holding = false;
    const { files, filesystem, left, pull, putFile } = rig({
      container,
      distinctIds: true,
      driver: (signal) => (holding ? held.driver(signal) : Promise.resolve()),
      filesystem: disk,
      limits,
      threshold: 1_000,
    });
    const body = (from: string) => ({ app: "com.acme.app", from });
    const accepted = await pull("got", body("Small"));
    expect(accepted.status).toBe(201);
    const stored = async () => (await filesystem.readdir(await files.folderOf(grant))).sort();
    expect(await stored()).toEqual(["got"]);

    const refused = async (name: string, request: unknown) => {
      const answer = await pull(name, request);
      return [answer.status, await answer.json()];
    };
    const cut = await refused("cut", body("Cut"));
    const missing = await refused("missing", body("Nope"));
    const big = await refused("big", body("Big"));
    await putFile("held.bin", "z".repeat(2_000));
    const full = await refused("full", body("Small"));
    await filesystem.rm(join(await files.folderOf(grant), "held.bin"));
    disk.free = 999;
    const short = await refused("short", body("Small"));
    disk.free = Number.MAX_SAFE_INTEGER;
    const dot = await refused("dot", body("."));
    const noFrom = await refused("nofrom", { app: "com.acme.app" });
    const linked = await refused("linked", body("Linked"));
    const piped = await refused("piped", body("Pipe"));
    const appleDouble = await refused("appledouble", body("._meta"));
    const backslash = await refused("backslash", body("a\\b"));
    const bodyRefusal = {
      error: { code: "BAD_REQUEST", message: "The body must be JSON with app and from" },
    };
    const badInputs = [
      ["an app with a space", { app: "my app", from: "Small" }, "my app is not an app id"],
      [
        "an app over 255 characters",
        { app: "a".repeat(256), from: "Small" },
        `${"a".repeat(256)} is not an app id`,
      ],
      [
        "a path over 1024 characters",
        body("d".repeat(1025)),
        `${"d".repeat(1025)} is not a path inside the app's container`,
      ],
      ["a body that is no JSON", "not json", undefined],
      ["a body one byte over 16 KiB", '{"app":"a","from":"d"}'.padEnd(16 * 1024 + 1), undefined],
    ] as const;
    const badOnes = [];
    for (const [title, request, message] of badInputs) {
      badOnes.push([
        title,
        await refused("bad", request),
        message === undefined ? bodyRefusal : { error: { code: "BAD_REQUEST", message } },
      ]);
    }
    holding = true;
    const first = pull("busy", body("Small"));
    await vi.waitFor(() => expect(held.seen.signal).toBeDefined());
    holding = false;
    const second = await refused("busy", body("Small"));
    const third = await refused("third", body("Small"));
    held.release();
    await first;

    expect(cut[0]).toBe(502);
    expect(cut[1]).toMatchObject({ error: { app: "com.acme.app", code: "APP_FILES_FAILED" } });
    expect(JSON.stringify(cut[1])).toContain("Copying out of com.acme.app failed: ");
    expect(missing).toEqual([
      404,
      { error: { code: "UNKNOWN_FILE", message: "No Nope in com.acme.app", name: "Nope" } },
    ]);
    expect(big).toEqual([
      413,
      {
        error: {
          code: "FILE_TOO_LARGE",
          message: "Big is over the 2 GiB limit for one pull",
          name: "big",
        },
      },
    ]);
    expect(full[0]).toBe(413);
    expect(full[1]).toMatchObject({ error: { code: "LEASE_FILES_FULL", leaseId: "ci" } });
    expect(short[0]).toBe(422);
    expect(short[1]).toMatchObject({ error: { code: "INSUFFICIENT_DISK_SPACE" } });
    expect(dot).toEqual([
      400,
      { error: { code: "BAD_REQUEST", message: ". is not a path inside the app's container" } },
    ]);
    expect(noFrom).toEqual([
      400,
      { error: { code: "BAD_REQUEST", message: "The body must be JSON with app and from" } },
    ]);
    expect(linked[0]).toBe(502);
    expect(linked[1]).toMatchObject({ error: { app: "com.acme.app", code: "APP_FILES_FAILED" } });
    expect(JSON.stringify(linked[1])).toContain(
      "Linked was left out of the pull. A pull keeps only files and folders, and the links inside a folder that stay inside that folder, with names it can copy.",
    );
    expect(piped[0]).toBe(502);
    expect(JSON.stringify(piped[1])).toContain(
      "Pipe was left out of the pull. A pull keeps only files and folders, and the links inside a folder that stay inside that folder, with names it can copy.",
    );
    expect(appleDouble[0]).toBe(502);
    expect(JSON.stringify(appleDouble[1])).toContain(
      "._meta was left out of the pull. A pull keeps only files and folders, and the links inside a folder that stay inside that folder, with names it can copy.",
    );
    expect(backslash[0]).toBe(502);
    expect(JSON.stringify(backslash[1])).toContain(
      "a\\\\b was left out of the pull. A pull keeps only files and folders, and the links inside a folder that stay inside that folder, with names it can copy.",
    );
    for (const [title, answer, expected] of badOnes) {
      expect([title, answer]).toEqual([title, [400, expected]]);
    }
    expect(second[0]).toBe(409);
    expect(second[1]).toMatchObject({ error: { code: "FILE_BUSY", name: "busy" } });
    expect(third[0]).toBe(413);
    expect(third[1]).toMatchObject({ error: { code: "LEASE_FILES_FULL", leaseId: "ci" } });
    expect(await stored()).toEqual(["busy", "got"]);
    expect(await left()).toEqual([]);

    const unknownApp = rig({
      container,
      driver: () =>
        Promise.reject(
          new LeaseFilesError(
            "UNKNOWN_APP",
            "com.acme.nope is not installed on the leased device",
            {
              app: "com.acme.nope",
            },
          ),
        ),
    });
    const noApp = await unknownApp.pull("got", { app: "com.acme.nope", from: "Small" });
    expect([noApp.status, await noApp.json()]).toEqual([
      404,
      {
        error: {
          app: "com.acme.nope",
          code: "UNKNOWN_APP",
          message: "com.acme.nope is not installed on the leased device",
        },
      },
    ]);
    expect(await unknownApp.left()).toEqual([]);
    expect(await unknownApp.filesystem.readdir(await unknownApp.files.folderOf(grant))).toEqual([]);
  });
});

describe("a pull's lifetime", () => {
  it("answers after 300 s though the driver has not returned and then stores nothing, ends with the lease, which waits for a driver that does not stop, and stores nothing when the lease ends before the rename", async () => {
    const container = { Small: tarOf([{ content: "s", name: "Small" }]) };
    const slow = heldDriver(false);
    const timing = rig({ container, driver: slow.driver });
    const timed = timing.pull("got", { app: "com.acme.app", from: "Small" });
    const timedState = promiseState(timed);
    await vi.waitFor(() => expect(slow.seen.signal).toBeDefined());
    timing.clock.advance(299_999);
    expect(timedState.state).toBe("pending");
    expect(slow.seen.signal?.aborted).toBe(false);
    timing.clock.advance(1);
    await vi.waitFor(() => expect(timedState.state).toBe("fulfilled"));
    const late = await timed;
    expect(late.status).toBe(502);
    expect(await late.json()).toEqual({
      error: {
        app: "com.acme.app",
        code: "APP_FILES_FAILED",
        message: "Copying out of com.acme.app did not finish in 300 s",
      },
    });
    expect(slow.seen.signal?.aborted).toBe(true);
    slow.release();
    await vi.waitFor(async () => expect(await timing.left()).toEqual([]));
    expect(await timing.filesystem.readdir(await timing.files.folderOf(grant))).toEqual([]);

    const ending = heldDriver(true);
    const ended = rig({ container, driver: ending.driver });
    const running = ended.pull("got", { app: "com.acme.app", from: "Small" });
    await vi.waitFor(() => expect(ending.seen.signal).toBeDefined());
    const leaseEnd = ended.files.leaseEnd.leaseEnded(ENDED, new AbortController().signal);
    const refused = await running;
    await leaseEnd;
    expect(ending.seen.signal?.aborted).toBe(true);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: { code: "UNKNOWN_LEASE" } });

    const racing = new EndingFilesystem();
    const raced = rig({ container, filesystem: racing });
    racing.whenUnpacked = () => {
      void raced.files.leaseEnd.leaseEnded(ENDED, new AbortController().signal);
    };
    const afterEnd = await raced.pull("got", { app: "com.acme.app", from: "Small" });
    expect(afterEnd.status).toBe(404);
    expect(await afterEnd.json()).toMatchObject({ error: { code: "UNKNOWN_LEASE" } });
  });
});
