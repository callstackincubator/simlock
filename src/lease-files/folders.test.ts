import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem, NodeTreeArchive } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { tarOf, type TarFixtureEntry } from "../test-support/tar.js";
import { createLeaseFiles, type LeaseFilesLimits } from "./index.js";

const identity = {
  ambient: false,
  name: "agent",
  principal: "agent-1",
  role: "agent",
  via: "token",
} as const;
const grant = { grantedAt: 1, id: "ci", platform: "ios" } as const;

interface RigOptions {
  readonly clock?: FakeClock;
  readonly filesystem?: MemoryFilesystem;
  readonly foldNames?: boolean;
  readonly freeDiskBytes?: number;
  readonly threshold?: number;
}

/** why: APFS and NTFS read two spellings of a name (case, composed or not, ς and σ) as one entry; the in-memory filesystem does not, so a test of a link that takes another entry's name asks for it on every call that names a path. */
class FoldingFilesystem extends MemoryFilesystem {
  async lstat(path: string) {
    return super.lstat(await this.#spelled(path));
  }

  async readlink(path: string) {
    return super.readlink(await this.#spelled(path));
  }

  async symlink(target: string, path: string) {
    return super.symlink(target, await this.#spelled(path));
  }

  async mkdirp(path: string, options?: Parameters<MemoryFilesystem["mkdirp"]>[1]) {
    return super.mkdirp(await this.#spelled(path), options);
  }

  async writeFileStream(
    path: string,
    body: ReadableStream<Uint8Array>,
    options?: Parameters<MemoryFilesystem["writeFileStream"]>[2],
  ) {
    return super.writeFileStream(await this.#spelled(path), body, options);
  }

  // why: each segment that exists under another spelling is read as that spelling; what does not exist yet keeps its own.
  async #spelled(path: string): Promise<string> {
    const key = (name: string) => name.normalize("NFD").toUpperCase();
    const segments = path.replaceAll("\\", "/").split("/").slice(1);
    let resolved = "";
    for (const [index, segment] of segments.entries()) {
      const names = await this.readdir(resolved === "" ? "/" : resolved).catch(() => undefined);
      const found = names?.includes(segment)
        ? segment
        : names?.find((other) => key(other) === key(segment));
      if (found === undefined) return `${resolved}/${segments.slice(index).join("/")}`;
      resolved = `${resolved}/${found}`;
    }
    return resolved;
  }
}

function rig(limits?: LeaseFilesLimits, counting = false, options: RigOptions = {}) {
  let issued = 0;
  const filesystem =
    options.filesystem ??
    (options.foldNames
      ? new FoldingFilesystem(options.freeDiskBytes)
      : new MemoryFilesystem(options.freeDiskBytes));
  const files = createLeaseFiles({
    ...(limits === undefined ? {} : { limits }),
    archive: new NodeTreeArchive(filesystem),
    clock: options.clock ?? new FakeClock(1_000),
    dataDirectory: "/data",
    diskPressureThreshold: () => options.threshold ?? 0,
    filesystem,
    findGrant: (id) => ({ ...grant, id }),
    // why: a fixed id gives the temporary folder a path a test can name.
    idGenerator: { generate: () => (counting ? `u${String(issued++)}` : "fixed") },
    logger: new NoopLogger(),
  });
  const put = async (
    name: string,
    body: BodyInit,
    action: "file" | "folder" = "folder",
    headers: Record<string, string> = {},
  ) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}`, {
        body,
        headers,
        method: "PUT",
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit),
      identity,
      { deviceId: "dev-1", id: "ci" },
      name,
      action,
    );
  const call = (method: "GET" | "DELETE", name?: string) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files${name === undefined ? "" : `/${name}`}`, {
        method,
      }),
      identity,
      { deviceId: "dev-1", id: "ci" },
      name,
    );
  const getFolder = (name: string) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/folder`),
      identity,
      { deviceId: "dev-1", id: "ci" },
      name,
      "folder",
    );
  const putTar = (name: string, entries: readonly TarFixtureEntry[]) => put(name, tarOf(entries));
  const at = async (path = "") => `${await files.folderOf(grant)}/${path}`.replace(/\/$/, "");
  return { at, call, files, filesystem, getFolder, put, putTar };
}

const BACKSLASH_NAME = "back\\slash";
// why: the archive joins paths with the host's separator, so on Windows a path reaches the filesystem with `\` between its parts.
const slashed = (path: string) => path.replaceAll("\\", "/");

// why: a file a command changes or removes while a folder is read, and a caller that goes away, are faults the in-memory filesystem has no way to make.
class FaultyFilesystem extends MemoryFilesystem {
  readonly faults = new Map<string, "vanish" | "shrink" | "grow" | "gate">();
  opened = 0;
  closed = 0;
  openGate: () => void = () => undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });

  // why: the in-memory filesystem reads `\` as a separator, and a Linux disk holds a name with one, as a command may have made it.
  override async readdir(path: string) {
    const names = await super.readdir(path);
    return slashed(path).endsWith("/MyApp.app") ? [...names, BACKSLASH_NAME] : names;
  }

  override async lstat(path: string) {
    return path.endsWith(BACKSLASH_NAME)
      ? { kind: "file" as const, mode: 0o644, uid: 0 }
      : super.lstat(path);
  }

  override async openFile(path: string) {
    const fault = [...this.faults].find(([suffix]) => slashed(path).endsWith(`/${suffix}`))?.[1];
    if (fault === "vanish") throw Object.assign(new Error(`gone: ${path}`), { code: "ENOENT" });
    const file = await super.openFile(path);
    this.opened += 1;
    const close = async () => {
      this.closed += 1;
      await file.close();
    };
    if (fault === "gate") {
      // why: the second chunk of a file arrives only when the test opens the gate, so a reader can go away while the writer awaits the file's read, not the sink's drain.
      const gate = this.#gate;
      const read = () => {
        const chunks = [new Uint8Array(1000).fill(1), new Uint8Array(1000).fill(2)];
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = chunks.shift();
            if (next === undefined) return controller.close();
            if (next[0] === 2) await gate;
            controller.enqueue(next);
          },
        });
      };
      return { ...file, close, read, size: 2000 };
    }
    if (fault === "shrink") return { ...file, close, size: file.size + 5 };
    if (fault === "grow") return { ...file, close, size: file.size - 3 };
    return { ...file, close };
  }
}

async function treeOf(answer: Response): Promise<MemoryFilesystem> {
  const tree = new MemoryFilesystem();
  await tree.mkdirp("/out");
  await new NodeTreeArchive(tree).unpack("/out", answer.body as ReadableStream<Uint8Array>, {
    links: "refuse",
    strip: 0,
  });
  return tree;
}

describe("a folder get from a lease's files", () => {
  it("is the folder's tar with what a command left that no tar may hold missing, and a file and a folder are each refused on the other's route", async () => {
    const filesystem = new FaultyFilesystem();
    const { at, call, getFolder, put, putTar } = rig(undefined, false, { filesystem });
    await putTar("MyApp.app", [
      { content: "<plist/>", name: "Info.plist" },
      { name: "d", type: "directory" },
      { content: "#!/bin/sh", mode: 0o755, name: "d/run" },
      { linkname: "Info.plist", name: "inner", type: "symlink" },
    ]);
    await putTar("empty", []);
    await put("plain.txt", "bytes", "file");
    const app = await at("MyApp.app");
    await filesystem.symlink("../../outside", `${app}/out`);
    filesystem.defineOther(`${app}/sock`);
    await putTar("vanishing", [{ content: "abc", name: "f" }]);
    await putTar("shrinking", [{ content: "abc", name: "f" }]);
    await putTar("growing", [{ content: "abcdef", name: "f" }]);
    await putTar("big", [{ content: "x".repeat(500_000), name: "f" }]);
    filesystem.faults.set("vanishing/f", "vanish");
    filesystem.faults.set("shrinking/f", "shrink");
    filesystem.faults.set("growing/f", "grow");

    const folder = await getFolder("MyApp.app");
    const spelled = await getFolder("MYAPP.APP");
    const emptied = await getFolder("empty");
    const missing = await getFolder("nope");
    const ofFile = await getFolder("plain.txt");
    const asFile = await call("GET", "MyApp.app");
    const grown = await getFolder("growing");
    const vanished = await getFolder("vanishing");
    const shrunk = await getFolder("shrinking");
    await putTar("gated", [{ content: "x".repeat(2000), name: "f" }]);
    filesystem.faults.set("gated/f", "gate");
    const away = await getFolder("big");
    const reader = (away.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const awayMidRead = await getFolder("gated");
    const midReader = (awayMidRead.body as ReadableStream<Uint8Array>).getReader();
    await midReader.read();
    const midCancelled = midReader.cancel();
    filesystem.openGate();
    // why: a writer that never learns the reader went away never ends the cancel, so the cancel is awaited after the assertion that names the leak.
    const cancelled = reader.cancel();

    expect(folder.status).toBe(200);
    expect(folder.headers.get("content-type")).toBe("application/octet-stream");
    expect(folder.headers.get("cache-control")).toBe("no-store");
    expect(folder.headers.get("content-length")).toBeNull();
    const tree = await treeOf(folder);
    expect((await tree.readdir("/out")).sort()).toEqual(["Info.plist", "d", "inner"]);
    expect(await tree.readFile("/out/Info.plist")).toBe("<plist/>");
    expect((await tree.lstat("/out/d/run")).mode & 0o777).toBe(0o755);
    expect(await tree.readlink("/out/inner")).toBe("Info.plist");
    expect((await tree.readdir("/out")).length).toBe(
      (await (await treeOf(spelled)).readdir("/out")).length,
    );
    expect(await (await treeOf(emptied)).readdir("/out")).toEqual([]);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "UNKNOWN_FILE", name: "nope" } });
    expect(ofFile.status).toBe(409);
    expect(await ofFile.json()).toEqual({
      error: {
        code: "NOT_A_FOLDER",
        message: "plain.txt is a file, not a folder",
        name: "plain.txt",
      },
    });
    expect(asFile.status).toBe(409);
    expect(await asFile.json()).toEqual({
      error: {
        code: "NOT_A_FILE",
        message: "MyApp.app is a folder, not a file",
        name: "MyApp.app",
      },
    });
    expect(await (await treeOf(grown)).readFile("/out/f")).toBe("abc");
    await expect(treeOf(vanished)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(treeOf(shrunk)).rejects.toThrow("changed while it was read");
    await expect.poll(() => filesystem.closed).toBe(filesystem.opened);
    await cancelled;
    await midCancelled;
  });
});

describe("a folder put to a lease's files", () => {
  it("is stored as the tar's tree under its name, whatever it holds and whatever it replaces", async () => {
    const { at, filesystem, put, putTar } = rig();

    const one = await putTar("one", [{ content: "hi", name: "a.txt" }]);
    const nested = await putTar("nested", [
      { name: "d", type: "directory" },
      { name: "d/e", type: "directory" },
      { name: "empty", type: "directory" },
      { content: "abc", name: "d/f.txt" },
    ]);
    const modes = await putTar("modes", [
      { content: "#!/bin/sh", mode: 0o755, name: "run" },
      { content: "x", mode: 0o600, name: "plain" },
    ]);
    const leftOut = await putTar("left-out", [
      { name: "./", type: "directory" },
      { content: "keep", name: "./a" },
      { content: "meta", name: "._a" },
      { name: "d", type: "directory" },
      { content: "meta", name: "d/._b" },
    ]);
    const linked = await putTar("linked", [
      { name: "d", type: "directory" },
      { content: "t", name: "t" },
      { linkname: "t", name: "l", type: "symlink" },
      { linkname: "../t", name: "d/up", type: "symlink" },
    ]);
    // why: a target is judged by its shape alone, so one that ends at nothing, or only after more `..` than names, is stored; the empty and `.` segments are dropped before it is read.
    const shapes = await putTar("shapes", [
      { name: "a/b", type: "directory" },
      { linkname: "../..", name: "a/b/root", type: "symlink" },
      { linkname: ".//../x//./y", name: "a/b/mixed", type: "symlink" },
      { linkname: "./a/", name: "in", type: "symlink" },
      { linkname: ".", name: "self", type: "symlink" },
    ]);
    const longName = `${"s".repeat(300)}/`.repeat(40);
    const dangling = await putTar("dangling", [{ linkname: longName, name: "l", type: "symlink" }]);
    const colon = await putTar("colon", [
      { content: "t", name: "c:d/t" },
      { linkname: "t", name: "c:d/l", type: "symlink" },
    ]);
    const longPath = `${"p".repeat(60)}/${"q".repeat(60)}/file.txt`;
    const pax = await putTar("pax", [
      { name: "pax_global_header", type: "global" },
      { content: "long", name: longPath },
    ]);
    const gnu = await putTar("gnu", [{ content: "long", gnu: true, name: longPath }]);
    const empty = await put("empty-tar", tarOf([]));
    await putTar("again", [{ content: "old", name: "old.txt" }]);
    const replacedFolder = await putTar("again", [{ content: "new", name: "new.txt" }]);
    await put("was-file", "plain bytes", "file");
    const replacedFile = await putTar("was-file", [{ content: "n", name: "n" }]);
    await putTar("Spelled", [{ content: "1", name: "one" }]);
    const otherSpelling = await putTar("SPELLED", [{ content: "2", name: "two" }]);
    const folderOverFile = await put("again", "now a file", "file");

    expect(one.status).toBe(201);
    expect(await one.json()).toEqual({ kind: "folder", name: "one", size: 2 });
    expect(await filesystem.readFile(await at("one/a.txt"))).toBe("hi");
    expect(await nested.json()).toEqual({ kind: "folder", name: "nested", size: 3 });
    expect(await filesystem.readdir(await at("nested/d/e"))).toEqual([]);
    expect(await filesystem.readdir(await at("nested/empty"))).toEqual([]);
    expect(await filesystem.readFile(await at("nested/d/f.txt"))).toBe("abc");
    expect(modes.status).toBe(201);
    expect((await filesystem.lstat(await at("modes/run"))).mode & 0o777).toBe(0o755);
    expect((await filesystem.lstat(await at("modes/plain"))).mode & 0o777).toBe(0o644);
    expect(leftOut.status).toBe(201);
    expect((await filesystem.readdir(await at("left-out"))).sort()).toEqual(["a", "d"]);
    expect(await filesystem.readdir(await at("left-out/d"))).toEqual([]);
    expect(linked.status).toBe(201);
    expect(await filesystem.readlink(await at("linked/l"))).toBe("t");
    expect(await filesystem.readFile(await at("linked/d/up"))).toBe("t");
    expect(dangling.status).toBe(201);
    expect(await filesystem.readlink(await at("dangling/l"))).toBe(longName);
    expect(colon.status).toBe(201);
    expect(await filesystem.readlink(await at("colon/c:d/l"))).toBe("t");
    expect(shapes.status).toBe(201);
    expect(
      await Promise.all(
        ["a/b/root", "a/b/mixed", "in", "self"].map(async (link) =>
          filesystem.readlink(await at(`shapes/${link}`)),
        ),
      ),
    ).toEqual(["../..", ".//../x//./y", "./a/", "."]);
    expect(pax.status).toBe(201);
    expect(await filesystem.readFile(await at(`pax/${longPath}`))).toBe("long");
    expect(gnu.status).toBe(201);
    expect(await filesystem.readFile(await at(`gnu/${longPath}`))).toBe("long");
    expect(empty.status).toBe(201);
    expect(await empty.json()).toEqual({ kind: "folder", name: "empty-tar", size: 0 });
    expect(await filesystem.readdir(await at("empty-tar"))).toEqual([]);
    expect(replacedFolder.status).toBe(201);
    expect(replacedFile.status).toBe(201);
    expect(await filesystem.readFile(await at("was-file/n"))).toBe("n");
    expect(otherSpelling.status).toBe(201);
    expect(
      (await filesystem.readdir(await at())).filter((name) => /^spelled$/i.test(name)),
    ).toEqual(["SPELLED"]);
    expect(await filesystem.readdir(await at("SPELLED"))).toEqual(["two"]);
    expect(folderOverFile.status).toBe(201);
    expect(await filesystem.readFile(await at("again"))).toBe("now a file");
  });

  it("is refused with the entry and the reason when a tar holds one the lease's folder cannot take, or is no tar, and the target and the folder are as before", async () => {
    const { at, filesystem, put, putTar } = rig(undefined, false, { foldNames: true });
    const unsafe = (entry: TarFixtureEntry, reason: string, shown = entry.name) =>
      ({
        body: tarOf([{ content: "ok", name: "fine" }, entry]),
        message: `${shown} ${reason}`,
      }) as const;
    const outside = "leads outside the folder";
    const linkOut = "is a link whose target the folder cannot keep";
    const taken = "is a link that takes the name of another entry";
    const notStorable = "is not a file, folder or link";
    const tooLong = "has a name that is too long";
    const longName = "n".repeat(256);
    const longPath = Array.from({ length: 6 }, () => "p".repeat(200)).join("/");
    const cutTar = tarOf([{ content: "c".repeat(1000), name: "big" }]).subarray(0, 700);
    const rows = [
      unsafe({ content: "x", name: "../x" }, outside),
      unsafe({ content: "x", name: "/x" }, outside),
      unsafe({ content: "x", name: "a/../b" }, outside),
      unsafe({ content: "x", name: "a\\b" }, "has a \\ in its name"),
      unsafe({ content: "x", name: longName }, tooLong),
      unsafe({ content: "x", name: longPath }, tooLong),
      unsafe({ linkname: "../x", name: "up", type: "symlink" }, linkOut),
      unsafe({ linkname: "../../x", name: "d/two", type: "symlink" }, linkOut),
      unsafe({ linkname: ".//../x", name: ".//x", type: "symlink" }, linkOut),
      unsafe({ linkname: "/etc/passwd", name: "abs", type: "symlink" }, linkOut),
      unsafe({ linkname: "", name: "empty", type: "symlink" }, linkOut),
      unsafe({ linkname: "d/../x", name: "sneaky", type: "symlink" }, linkOut),
      unsafe({ linkname: "d/..", name: "back-in", type: "symlink" }, linkOut),
      unsafe({ linkname: "..\\x", name: "back", type: "symlink" }, linkOut),
      unsafe({ linkname: "C:/x", name: "drive", type: "symlink" }, linkOut),
      {
        body: tarOf([
          { linkname: "..", name: "x/b", type: "symlink" },
          { linkname: "b/..", name: "x/c", type: "symlink" },
        ]),
        message: `x/c ${linkOut}`,
      },
      {
        // why: a link sits in a folder of its own, made before any link, so a link of that folder's name finds the name taken.
        body: tarOf([
          { linkname: "sub", name: "a", type: "symlink" },
          { linkname: ".", name: "a/victim", type: "symlink" },
        ]),
        message: `a ${taken}`,
      },
      ...(
        [
          [{ content: "file", name: "x" }, "x", "x"],
          [{ content: "file", name: "d/\u00e9" }, "d/e\u0301", "d/e\u0301"],
          [{ content: "file", name: "d/\u03c2" }, "d/\u03c3", "d/\u03c3"],
          [{ name: "Dir", type: "directory" }, "dIR", "dIR"],
        ] as const
      ).map(([entry, name, shown]) => ({
        // why: the filesystem decides which spellings are one name, so a link made over another entry fails there, not in a comparison of text.
        body: tarOf([entry, { linkname: "fine", name, type: "symlink" }]),
        message: `${shown} ${taken}`,
      })),
      {
        body: tarOf([
          { linkname: "a", name: "m", type: "symlink" },
          { linkname: "b", name: "M", type: "symlink" },
        ]),
        message: `M ${taken}`,
      },
      unsafe(
        { linkname: "fine", name: "l", type: "symlink" },
        "is a link, which this machine cannot store",
      ),
      ...["tl", "tf", "td/f"].map((name) =>
        unsafe(
          name === "tl" ? { linkname: "fine", name, type: "symlink" } : { content: "x", name },
          "has a path or a link target too long for this machine",
        ),
      ),
      unsafe(
        { name: "td", type: "directory" },
        "has a path or a link target too long for this machine",
      ),
      unsafe({ linkname: "fine", name: "h", type: "hardlink" }, notStorable),
      unsafe({ name: "f", type: "fifo" }, notStorable),
      unsafe({ name: "d", type: "device" }, notStorable),
      {
        body: tarOf(Array.from({ length: 100_001 }, () => ({ name: "e", type: "directory" }))),
        message: "e is over the limit of 100000 entries",
      },
      { body: new TextEncoder().encode("x".repeat(600)), message: "The body is not a tar archive" },
      { body: cutTar, message: "The body is not a tar archive" },
    ];
    await putTar("keep", [{ content: "before", name: "old.txt" }]);
    // why: a Windows account that may not create links answers EPERM at the link.
    filesystem.defineFailure(`${await at()}/.upload-fixed/l`, "EPERM");
    // why: a volume refuses a path or a link target over its own limit with ENAMETOOLONG, at a link, a file or a folder.
    for (const name of ["tl", "tf", "td"]) {
      filesystem.defineFailure(`${await at()}/.upload-fixed/${name}`, "ENAMETOOLONG");
    }

    const answers = [];
    for (const row of rows) {
      const answer = await put("keep", row.body);
      answers.push({ body: await answer.json(), status: answer.status });
    }

    expect(answers.map((answer) => answer.status)).toEqual(rows.map(() => 400));
    expect(
      answers.map((answer) => (answer.body as { error: { message: string } }).error.message),
    ).toEqual(
      rows.map((row) =>
        row.message.startsWith("The body") ? row.message : `Folder keep: ${row.message}`,
      ),
    );
    expect(await filesystem.readdir(await at())).toEqual(["keep"]);
    expect(await filesystem.readdir(await at("keep"))).toEqual(["old.txt"]);
  });

  it("is passed the link's own error when a link fails for another reason than a refused link", async () => {
    const { at, filesystem, put } = rig();
    const body = tarOf([{ linkname: "t", name: "l", type: "symlink" }]);
    expect((await put("ok", body)).status).toBe(201);
    filesystem.defineFailure(`${await at()}/.upload-fixed/l`, "EIO");

    await expect(put("broken", body)).rejects.toMatchObject({ code: "EIO" });
    expect(await filesystem.readdir(await at())).toEqual(["ok"]);
  });

  it("is refused when it passes the size of one folder or the lease's bytes, or its name is being written, and nothing of it stays", async () => {
    const { at, filesystem, put, putTar } = rig(
      { fileBytes: 4_000, leaseBytes: 5_000, silenceMs: 330_000 },
      true,
    );
    const big = tarOf([{ content: "b".repeat(4_000), name: "big" }]);
    await put("held", "f".repeat(3_500), "file");
    const busy = new TransformStream<Uint8Array>();
    const first = put("busy", busy.readable);
    const writer = busy.writable.getWriter();
    await writer.write(new Uint8Array(1));
    await vi.waitFor(async () =>
      expect(await filesystem.readdir(await at())).toContain(".upload-u1"),
    );

    const declared = await put("declared", "x", "folder", { "content-length": "5000" });
    const streamed = await put("streamed", big);
    const full = await putTar("full", [{ content: "f", name: "f" }]);
    const second = await put("BUSY", big);
    const fileOverFolder = await put("Busy", "x", "file");
    // why: the in-memory filesystem shows a file only once its body ends, so the write call is what shows the upload running.
    const writing = vi.spyOn(filesystem, "writeFileStream");
    const busyFile = new TransformStream<Uint8Array>();
    const firstFile = put("busy-file", busyFile.readable, "file");
    const fileWriter = busyFile.writable.getWriter();
    await fileWriter.write(new Uint8Array(1));
    await vi.waitFor(() => expect(writing).toHaveBeenCalledTimes(1));
    const folderOverFile = await put("BUSY-FILE", big);
    await fileWriter.close();
    await firstFile;
    await writer.close();
    await first;

    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({
      error: {
        code: "FILE_TOO_LARGE",
        message: "Folder declared is over the 2 GiB limit for one folder",
      },
    });
    expect(streamed.status).toBe(413);
    expect(await streamed.json()).toMatchObject({
      error: {
        code: "FILE_TOO_LARGE",
        message: "Folder streamed is over the 2 GiB limit for one folder",
      },
    });
    expect(full.status).toBe(413);
    expect(await full.json()).toMatchObject({ error: { code: "LEASE_FILES_FULL" } });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "FILE_BUSY", name: "BUSY" } });
    expect(fileOverFolder.status).toBe(409);
    expect(await fileOverFolder.json()).toMatchObject({
      error: { code: "FILE_BUSY", name: "Busy" },
    });
    expect(folderOverFile.status).toBe(409);
    expect(await folderOverFile.json()).toMatchObject({
      error: { code: "FILE_BUSY", name: "BUSY-FILE" },
    });
    expect((await filesystem.readdir(await at())).sort()).toEqual(["busy-file", "held"]);
  });

  it("keeps answering with the old file under its exact name until a file put replaces it, and removes the other spellings and a folder of that name first", async () => {
    const { at, call, filesystem, put, putTar } = rig();
    await put("a.txt", "old", "file");
    await put("A.TXT", "other", "file");
    await filesystem.writeFileAtomic(await at("a.Txt"), "third");
    await putTar("b.txt", [{ content: "in", name: "f" }]);
    const rename = filesystem.rename.bind(filesystem);
    const during: { name: string; status: number; body: string }[] = [];
    vi.spyOn(filesystem, "rename").mockImplementation(async (from, to) => {
      const name = to.slice(Math.max(to.lastIndexOf("/"), to.lastIndexOf("\\")) + 1);
      const answer = await call("GET", name);
      during.push({ body: await answer.text(), name, status: answer.status });
      await rename(from, to);
    });

    await put("A.TXT", "new", "file");
    await put("b.txt", "now a file", "file");

    expect(during.slice(0, 1)).toEqual([{ body: "other", name: "A.TXT", status: 200 }]);
    expect((await filesystem.readdir(await at())).sort()).toEqual(["A.TXT", "b.txt"]);
    expect(await filesystem.readFile(await at("A.TXT"))).toBe("new");
    expect(await filesystem.readFile(await at("b.txt"))).toBe("now a file");

    // why: a DELETE between the listing and the clearing removes the entry, and the put still lands.
    const lstat = filesystem.lstat.bind(filesystem);
    let looks = 0;
    vi.spyOn(filesystem, "lstat").mockImplementation(async (path) => {
      // why: the first look is the listing's, the second is the clearing's.
      looks += slashed(path).endsWith("/b.txt") ? 1 : 0;
      if (looks === 2) await filesystem.rm(path);
      return lstat(path);
    });
    const raced = await put("b.txt", "after the race", "file");
    expect(raced.status).toBe(201);
    expect(await filesystem.readFile(await at("b.txt"))).toBe("after the race");
  });

  it("is refused when the disk is low, when no byte arrives for 330 s, or when the lease ends during it, and nothing of it stays", async () => {
    const tar = tarOf([{ content: "x".repeat(2_000), name: "big" }]);
    const low = rig(undefined, false, { freeDiskBytes: 10, threshold: 100 });
    const lowAnswer = await low.put("low", tar);
    expect(lowAnswer.status).toBe(422);
    expect(await lowAnswer.json()).toMatchObject({ error: { code: "INSUFFICIENT_DISK_SPACE" } });
    expect(await low.filesystem.readdir(await low.at())).toEqual([]);

    const clock = new FakeClock(1_000);
    const quiet = rig(undefined, true, { clock });
    const stream = new TransformStream<Uint8Array>();
    const stalled = quiet.put("quiet", stream.readable);
    const writer = stream.writable.getWriter();
    await writer.write(tar.subarray(0, 700));
    await vi.waitFor(async () =>
      expect(await quiet.filesystem.readdir(await quiet.at())).toContain(".upload-u0"),
    );
    const settled = promiseState(stalled);
    clock.advance(329_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled.state, "after 329.999 s with no byte").toBe("pending");
    clock.advance(1);
    await vi.waitFor(() => expect(settled.state, "after 330 s with no byte").toBe("fulfilled"));
    const stalledAnswer = await stalled;
    expect(stalledAnswer.status).toBe(408);
    expect(await stalledAnswer.json()).toMatchObject({ error: { code: "UPLOAD_STALLED" } });
    expect(await quiet.filesystem.readdir(await quiet.at())).toEqual([]);

    const ending = rig(undefined, true);
    const open = new TransformStream<Uint8Array>();
    const interrupted = ending.put("ending", open.readable);
    const openWriter = open.writable.getWriter();
    await openWriter.write(tar.subarray(0, 700));
    await vi.waitFor(async () =>
      expect(await ending.filesystem.readdir(await ending.at())).toContain(".upload-u0"),
    );
    await ending.files.leaseEnd.leaseEnded(
      {
        deviceId: "dev-1",
        grantedAt: 1,
        leaseId: "ci",
        ownerId: "agent-1",
        platform: "ios",
        reason: "explicit",
      },
      new AbortController().signal,
    );
    const endedAnswer = await interrupted;
    expect(endedAnswer.status).toBe(404);
    expect(await endedAnswer.json()).toMatchObject({ error: { code: "UNKNOWN_LEASE" } });
    expect(await ending.filesystem.readdir("/data/lease-files")).toEqual([]);
  });

  it("is listed with its kind and its files' sizes beside the files, and is deleted by any spelling of its name", async () => {
    const { at, call, filesystem, put, putTar } = rig();
    await put("plain.bin", "12345", "file");
    await putTar("App.app", [
      { content: "abc", name: "a" },
      { name: "d", type: "directory" },
      { content: "de", name: "d/b" },
    ]);
    await filesystem.mkdirp(await at("built"));
    await filesystem.writeFileAtomic(await at("built/out.txt"), "wxyz");
    await filesystem.mkdirp(await at("my folder"));
    await filesystem.symlink("plain.bin", await at("alias"));

    const listed = await (await call("GET")).json();
    const deleted = await call("DELETE", "APP.APP");
    const deletedFile = await call("DELETE", "plain.bin");
    const missing = await call("DELETE", "App.app");

    expect(listed).toEqual({
      files: [
        { kind: "folder", name: "App.app", size: 5 },
        { kind: "folder", name: "built", size: 4 },
        { kind: "file", name: "plain.bin", size: 5 },
      ],
    });
    expect(deleted.status).toBe(204);
    expect(deletedFile.status).toBe(204);
    expect(await filesystem.readdir(await at())).toEqual(["alias", "built", "my folder"]);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "UNKNOWN_FILE" } });
  });
});

describe("a worker's relay target for a lease's files", () => {
  it("takes a stored folder by PUT and by GET, and by no other method", async () => {
    const { at, files, filesystem, putTar } = rig();
    await putTar("kept", [{ content: "old", name: "old.txt" }]);
    const folder = (method?: string) =>
      files.relayTarget(
        method === undefined
          ? new Request("http://worker/files/leases/ci/kept/folder")
          : new Request("http://worker/files/leases/ci/kept/folder", { method }),
      );

    const replaced = await files.relayTarget(
      new Request("http://worker/files/leases/ci/kept/folder", {
        body: tarOf([{ content: "new", name: "new.txt" }]),
        method: "PUT",
      }),
    );
    const read = await folder();
    const other = await folder("POST");

    expect(replaced.status).toBe(201);
    expect(read.status).toBe(200);
    // why: the tar carries each entry's own header fields, so the body is read back as a tree rather than compared byte for byte.
    expect(await (await treeOf(read)).readdir("/out")).toEqual(["new.txt"]);
    expect(other.status).toBe(400);
    expect(await other.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(await filesystem.readdir(await at("kept"))).toEqual(["new.txt"]);
  });
});
