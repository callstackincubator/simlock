import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FakeClock } from "../clock/index.js";
import { JsonLinesLogger, MemoryLogSink, NodeFileLogSink, NoopLogger } from "./index.js";

describe("JsonLinesLogger", () => {
  it("writes one JSON object per line with timestamp, level, module, message, and fields", () => {
    const clock = new FakeClock(1_000);
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock, level: "debug", module: "daemon", sink });

    logger.info("Daemon starting", { version: "1.0.0" });

    expect(sink.records).toHaveLength(1);
    expect(sink.records).toEqual([
      {
        timestamp: 1_000,
        level: "info",
        module: "daemon",
        message: "Daemon starting",
        fields: { version: "1.0.0" },
      },
    ]);
  });

  it("omits the fields key when no fields are given", () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), sink });

    logger.info("Daemon starting");

    expect(sink.records[0]).not.toHaveProperty("fields");
  });

  it("derives the timestamp from the injected clock, never Date.now", () => {
    const clock = new FakeClock(42);
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock, sink });

    logger.info("tick");
    clock.advance(1_000);
    logger.info("tock");

    expect(sink.records.map((record) => record.timestamp)).toEqual([42, 1_042]);
  });

  it("filters records below the configured level", () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), level: "warn", sink });

    logger.debug("too quiet");
    logger.info("still too quiet");
    logger.warn("loud enough");
    logger.error("also loud enough");

    expect(sink.records.map((record) => record.message)).toEqual([
      "loud enough",
      "also loud enough",
    ]);
  });

  it("defaults to the info level", () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), sink });

    logger.debug("dropped");
    logger.info("kept");

    expect(sink.records.map((record) => record.message)).toEqual(["kept"]);
  });

  it("nests grandchild module scopes", () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), module: "daemon", sink });

    logger.child("server").child("connection").info("opened");

    expect(sink.records[0]?.module).toBe("daemon.server.connection");
  });

  it("a child logger inherits the configured level", () => {
    const sink = new MemoryLogSink();
    const logger = new JsonLinesLogger({ clock: new FakeClock(), level: "error", sink });

    logger.child("server").warn("dropped");
    logger.child("server").error("kept");

    expect(sink.records.map((record) => record.message)).toEqual(["kept"]);
  });

  it("does not throw to its caller when the sink's write throws, and writes the next record", () => {
    const sink = new MemoryLogSink();
    const write = sink.write.bind(sink);
    let full = true;
    sink.write = (line) => {
      if (full) throw new Error("no space left on device");
      write(line);
    };
    const logger = new JsonLinesLogger({ clock: new FakeClock(), sink });

    expect(() => logger.child("server").warn("lost")).not.toThrow();
    full = false;
    logger.warn("kept");

    expect(sink.records.map((record) => record.message)).toEqual(["kept"]);
  });
});

describe("NoopLogger", () => {
  it("accepts a record at every level without throwing, and returns itself for child()", () => {
    const logger = new NoopLogger();
    expect(() => {
      logger.debug("x");
      logger.info("x");
      logger.warn("x");
      logger.error("x");
    }).not.toThrow();
    expect(logger.child("scoped")).toBe(logger);
  });
});

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "simlock-logger-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("NodeFileLogSink", () => {
  // why: Windows has no owner-only file mode.
  it.skipIf(process.platform === "win32")(
    "creates the file it holds owner-only, the current file and the rotated generation alike",
    async () => {
      // why: #685: a rotated generation is a file this class creates too (`openSync(path, "a")`
      // after each rename). A restrictive umask in the test environment would mask what the code
      // actually asks for, so pin the one every real host starts from.
      const previousUmask = process.umask(0o022);
      try {
        const directory = await tempDir();
        const path = join(directory, "daemon.log");
        // why: the second write passes the 12-byte cap — that rotation is part of what this asserts.
        const sink = new NodeFileLogSink({ maxBytes: 12, path });
        sink.write("first");
        sink.write("second");
        sink.close();

        expect({
          current: (await stat(path)).mode & 0o777,
          rotated: (await stat(`${path}.1`)).mode & 0o777,
        }).toEqual({ current: 0o600, rotated: 0o600 });
      } finally {
        process.umask(previousUmask);
      }
    },
  );

  it("appends one line per write to the target file", async () => {
    const directory = await tempDir();
    const path = join(directory, "daemon.log");
    const sink = new NodeFileLogSink({ path });

    sink.write('{"a":1}');
    sink.write('{"a":2}');
    sink.close();

    expect(await readFile(path, "utf8")).toBe('{"a":1}\n{"a":2}\n');
  });

  it("creates the parent directory if missing", async () => {
    const directory = await tempDir();
    const path = join(directory, "nested", "daemon.log");
    const sink = new NodeFileLogSink({ path });

    sink.write("hello");
    sink.close();

    expect(await readFile(path, "utf8")).toBe("hello\n");
  });

  it("picks up the existing file size so rotation still triggers across restarts", async () => {
    const directory = await tempDir();
    const path = join(directory, "daemon.log");
    const first = new NodeFileLogSink({ path, maxBytes: 40 });
    first.write("a".repeat(30));
    first.close();

    const second = new NodeFileLogSink({ path, maxBytes: 40 });
    second.write("b".repeat(30));
    second.close();

    expect(await readdir(directory)).toEqual(["daemon.log", "daemon.log.1"]);
  });

  it("rotates to <path>.1 once a write would exceed the cap, keeping exactly one generation", async () => {
    const directory = await tempDir();
    const path = join(directory, "daemon.log");
    // why: the first three lines total 29 bytes, under the 30-byte cap, so only the fourth write rotates.
    const sink = new NodeFileLogSink({ path, maxBytes: 30 });

    sink.write("first");
    sink.write("second");
    sink.write("third-line-here");
    sink.write("fourth");
    sink.close();

    const entries = await readdir(directory);
    expect(entries.sort()).toEqual(["daemon.log", "daemon.log.1"]);
    const rotated = await readFile(join(directory, "daemon.log.1"), "utf8");
    expect(rotated).toBe("first\nsecond\nthird-line-here\n");
    const current = await readFile(path, "utf8");
    expect(current).toBe("fourth\n");
  });

  it("replaces an existing rotated generation instead of accumulating them", async () => {
    const directory = await tempDir();
    const path = join(directory, "daemon.log");
    const sink = new NodeFileLogSink({ path, maxBytes: 10 });

    sink.write("aaaaaaaaaa");
    sink.write("bbbbbbbbbb");
    sink.write("cccccccccc");
    sink.close();

    expect(await readdir(directory)).toEqual(["daemon.log", "daemon.log.1"]);
    expect(await readFile(join(directory, "daemon.log.1"), "utf8")).toContain("bbbbbbbbbb");
    expect(await readFile(join(directory, "daemon.log.1"), "utf8")).not.toContain("aaaaaaaaaa");
  });
});
