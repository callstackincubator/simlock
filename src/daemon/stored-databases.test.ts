import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { NodeFilesystem } from "../ports/filesystem/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import { storedDatabasesOf } from "./stored-databases.js";

// why: a damaged file of the worker beside a gateway cannot be made under a running daemon, and losing this path either blocks every update of that machine or hides that a file was not compared.
it("leaves out a file that is missing, and one that cannot be read with a warning that names it, and still compares the others", async () => {
  const root = await mkdtemp(join(tmpdir(), "simlock-stored-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const [dataDirectory, workerDirectory] = [join(root, "gateway"), join(root, "worker")];
  await mkdir(dataDirectory);
  await mkdir(workerDirectory);
  const sqlite = new NodeSqliteOpener();
  const state = await sqlite.open(join(dataDirectory, "state.db"), { readOnly: false });
  state.exec("CREATE TABLE schema_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
  state.exec("INSERT INTO schema_versions VALUES ('tokens', 4)");
  state.close();
  await writeFile(join(workerDirectory, "state.db"), "not a database, but long enough to be read");
  const sink = new MemoryLogSink();
  const databases = storedDatabasesOf({
    dataDirectory,
    filesystem: new NodeFilesystem(),
    logger: new JsonLinesLogger({ clock: new FakeClock(1), level: "warn", sink }),
    sqlite,
    workerDirectory,
  });

  const own = { file: "state.db", ofWorker: false, parts: new Map([["tokens", 4]]) };
  expect(await databases(false)).toEqual([own]);
  expect(sink.records).toEqual([]);
  expect(await databases(true)).toEqual([own]);
  expect(sink.records).toMatchObject([
    { level: "warn", fields: { path: join(workerDirectory, "state.db") } },
  ]);
});
