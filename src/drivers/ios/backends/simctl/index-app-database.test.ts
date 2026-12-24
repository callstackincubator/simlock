import { afterEach, describe, expect, it } from "vitest";
import type { SourceFile } from "./source-data.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import {
  APP_DATABASE_HEADER_BYTES,
  appDatabaseBytes,
  appDatabaseChecksum,
  appDatabaseCrcLow,
  plantBytes,
  readBytes,
} from "../../testing.js";
import {
  deviceRoot,
  driverData,
  plantManagedDevice,
  simctl,
  sourcesSetPath,
} from "../../test-slim.js";
import {
  RecordingLogger,
  createDriver,
  listFixture,
  listInvocation,
  scopedRunners,
  seedUdid,
  seededDatabase,
  spec,
  copyCreate,
} from "../../test-index.js";

afterEach(() => {
  scopedRunners.length = 0;
});

const lineageUdid = "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB";
const secondLineageUdid = "EEEEEEEE-7777-8888-9999-FFFFFFFFFFFF";
const copyUdid = "CCCCCCCC-4444-5555-6666-DDDDDDDDDDDD";
const csstore = "data/var/db/lsd/com.apple.LaunchServices-33554481-v2.csstore";
const WINDOW = 1_048_576;

const ascii = (text: string): Buffer => Buffer.from(text, "latin1");
const utf16 = (text: string): Buffer => Buffer.from(text, "utf16le");

/** why: a copy's provision over a seed that recorded its database, ending before any boot. */
async function provisionWithDatabase(options: {
  readonly lineage: readonly string[];
  readonly stored: Buffer;
}): Promise<Buffer> {
  const database = await seededDatabase({
    files: [{ kind: "file", relativePath: csstore }],
    lineage: options.lineage,
  });
  const runner = new ScriptedProcessRunner([
    { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
    {
      match: copyCreate(),
      result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
    },
  ]);
  const filesystem = new MemoryFilesystem();
  await plantManagedDevice(filesystem);
  await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
  await plantBytes(filesystem, `${sourcesSetPath}/${seedUdid}/${csstore}`, options.stored);
  const driver = await createDriver(runner, new FakeClock(), filesystem, database);

  await driver.provision(spec);

  expect(await filesystem.exists(`${deviceRoot}/${copyUdid}/${csstore}`), "database kept").toBe(
    true,
  );
  return readBytes(filesystem, `${deviceRoot}/${copyUdid}/${csstore}`);
}

/** why: the counter that makes a body's CRC low 16 bits `target` once its UDID is the copy's; the counter sits where the swap does not touch it. */
function counterForCrc(target: number, body: (counter: number, udid: string) => Buffer): number {
  for (let counter = 0; counter < 1_000_000; counter += 1) {
    if (appDatabaseCrcLow(body(counter, copyUdid)) === target) return counter;
  }
  throw new Error(`no body has a checksum of ${String(target)}`);
}

describe("iOS simulators copy keeps its app database", () => {
  it("a copy of a source that recorded its app database, whose database fits the checksum rule, keeps it with its own UDID, its old length and the checksum of its new bytes", async () => {
    const spanningBody = Buffer.alloc(WINDOW + 4_000, 0x20);
    ascii(lineageUdid).copy(spanningBody, WINDOW - APP_DATABASE_HEADER_BYTES - 10);
    const expectedSpanning = Buffer.from(spanningBody);
    ascii(copyUdid).copy(expectedSpanning, WINDOW - APP_DATABASE_HEADER_BYTES - 10);
    const withCounter = (counter: number, udid: string): Buffer => {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(counter);
      return Buffer.concat([ascii(`/Devices/${udid}/`), bytes]);
    };
    const lowCrc = [0, 1, 2].map((target) => {
      const counter = counterForCrc(target, withCounter);
      return {
        name: `low bits ${String(target)}`,
        lineage: [lineageUdid],
        before: withCounter(counter, lineageUdid),
        after: withCounter(counter, copyUdid),
      };
    });
    const cases = [
      {
        name: "one UDID",
        lineage: [lineageUdid],
        before: ascii(`/Devices/${lineageUdid}/data`),
        after: ascii(`/Devices/${copyUdid}/data`),
      },
      {
        name: "two UDIDs, both in the file",
        lineage: [lineageUdid, secondLineageUdid],
        before: ascii(`/${lineageUdid}/a /${secondLineageUdid}/b`),
        after: ascii(`/${copyUdid}/a /${copyUdid}/b`),
      },
      {
        name: "UTF-16",
        lineage: [lineageUdid],
        before: utf16(`path ${lineageUdid} end`),
        after: utf16(`path ${copyUdid} end`),
      },
      {
        name: "longer than a window, a UDID across its boundary",
        lineage: [lineageUdid],
        before: spanningBody,
        after: expectedSpanning,
      },
      ...lowCrc,
    ];
    for (const attempt of cases) {
      const stored = appDatabaseBytes(attempt.before, { trailing: 7 });

      const bytes = await provisionWithDatabase({ lineage: attempt.lineage, stored });

      expect(bytes.length, attempt.name).toBe(stored.length);
      expect(bytes.readUInt32LE(12), attempt.name).toBe(stored.readUInt32LE(12));
      expect(
        bytes.subarray(APP_DATABASE_HEADER_BYTES, APP_DATABASE_HEADER_BYTES + attempt.after.length),
        attempt.name,
      ).toEqual(attempt.after);
      expect(bytes.readUInt16LE(6), attempt.name).toBe(appDatabaseChecksum(attempt.after));
    }
  });

  it("a copy whose app database cannot be kept loses it before the boot, is still provisioned, and logs the source's reason once", async () => {
    const body = ascii(`/Devices/${lineageUdid}/data`);
    const valid = appDatabaseBytes(body);
    const with4 = (bytes: Buffer, patch: (copy: Buffer) => void): Buffer => {
      const copy = Buffer.from(bytes);
      patch(copy);
      return copy;
    };
    const listed: SourceFile[] = [{ kind: "file", relativePath: csstore }];
    const unknown = "unknown format";
    const cases: {
      readonly name: string;
      readonly bytes: Buffer | undefined;
      readonly files: SourceFile[];
      readonly reason: string | undefined;
    }[] = [
      {
        name: "stored checksum is not the computed one",
        bytes: appDatabaseBytes(body, { checksum: appDatabaseChecksum(body) ^ 1 }),
        files: listed,
        reason: unknown,
      },
      {
        name: "not bdsl",
        bytes: with4(valid, (copy) => copy.write("bdsx", 0, "latin1")),
        files: listed,
        reason: unknown,
      },
      {
        name: "shorter than its own header",
        bytes: valid.subarray(0, 10),
        files: listed,
        reason: unknown,
      },
      {
        name: "recorded length under 100",
        // why: its checksum is the one an empty body gives, so only the length keeps the rule from fitting it.
        bytes: appDatabaseBytes(body, {
          checksum: appDatabaseChecksum(new Uint8Array()),
          length: 99,
        }),
        files: listed,
        reason: unknown,
      },
      {
        name: "recorded length over the file's size",
        bytes: appDatabaseBytes(body, { length: valid.length + 1 }),
        files: listed,
        reason: unknown,
      },
      ...[0, 1, 2].map((stored) => ({
        name: `stored checksum ${String(stored)}`,
        bytes: appDatabaseBytes(body, { checksum: stored }),
        files: listed,
        reason: unknown,
      })),
      {
        name: "not listed by its source",
        bytes: valid,
        files: [],
        reason: "not recorded by its source",
      },
      {
        name: "listed as unreadable",
        bytes: valid,
        files: [{ kind: "unreadable", relativePath: csstore }],
        reason: "not recorded by its source",
      },
      { name: "no database file", bytes: undefined, files: listed, reason: undefined },
    ];
    for (const attempt of cases) {
      const database = await seededDatabase({ files: attempt.files, lineage: [lineageUdid] });
      const sourceId = database.prepare("SELECT source_id FROM ios_source_data").get()?.[
        "source_id"
      ] as string;
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        {
          match: copyCreate(),
          result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
        },
        {
          match: copyCreate(),
          result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
        },
      ]);
      const filesystem = new MemoryFilesystem();
      const logger = new RecordingLogger();
      await plantManagedDevice(filesystem);
      await filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
      const plant = async (): Promise<void> => {
        await filesystem.rm(`${sourcesSetPath}/${seedUdid}/${csstore}`);
        await plantBytes(
          filesystem,
          `${sourcesSetPath}/${seedUdid}/${csstore}`,
          attempt.bytes ?? Buffer.alloc(0),
        );
        if (attempt.bytes === undefined)
          await filesystem.rm(`${sourcesSetPath}/${seedUdid}/${csstore}`);
      };
      await plant();
      const driver = await createDriver(runner, new FakeClock(), filesystem, database, logger);

      await driver.provision(spec);
      await plant();
      await driver.provision(spec);

      expect(await filesystem.exists(`${deviceRoot}/${copyUdid}/${csstore}`), attempt.name).toBe(
        attempt.bytes !== undefined && attempt.reason === undefined,
      );
      expect(logger.warnings, attempt.name).toEqual(
        attempt.reason === undefined
          ? []
          : [
              `app database of source ${sourceId} is not kept (${attempt.reason}); its copies rebuild it at boot`,
            ],
      );
    }
  });

  it("a copy whose app database checksum cannot be read or written is deleted with simctl delete and the provision throws that error", async () => {
    class UnreadableDatabase extends MemoryFilesystem {
      override async openFile(path: string): ReturnType<MemoryFilesystem["openFile"]> {
        if (path.endsWith(".csstore")) throw new Error("input/output error");
        return super.openFile(path);
      }
    }
    class UnwritableChecksum extends MemoryFilesystem {
      override async writeAt(path: string, offset: number, bytes: Uint8Array): Promise<void> {
        if (path.endsWith(".csstore") && bytes.length === 2) throw new Error("disk full");
        await super.writeAt(path, offset, bytes);
      }
    }
    const cases = [
      { name: "read", filesystem: new UnreadableDatabase(), error: "input/output error" },
      { name: "write", filesystem: new UnwritableChecksum(), error: "disk full" },
    ];
    for (const attempt of cases) {
      const database = await seededDatabase({
        files: [{ kind: "file", relativePath: csstore }],
        lineage: [lineageUdid],
      });
      const runner = new ScriptedProcessRunner([
        { match: listInvocation, result: { code: 0, stderr: "", stdout: listFixture } },
        {
          match: copyCreate(),
          result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
        },
        { match: simctl("delete", copyUdid) },
      ]);
      await plantManagedDevice(attempt.filesystem);
      await attempt.filesystem.mkdirp(`${deviceRoot}/${copyUdid}/data`);
      await plantBytes(
        attempt.filesystem,
        `${sourcesSetPath}/${seedUdid}/${csstore}`,
        appDatabaseBytes(ascii(`/Devices/${lineageUdid}/`)),
      );
      const driver = await createDriver(runner, new FakeClock(), attempt.filesystem, database);

      await expect(driver.provision(spec), attempt.name).rejects.toThrow(attempt.error);

      expect(
        runner.calls.map((call) => call.args.slice(3).join(" ")),
        attempt.name,
      ).toEqual([
        "list -j devicetypes runtimes",
        `create ${driverData.name} ${driverData.deviceTypeId} ${driverData.runtimeId}`,
        `delete ${copyUdid}`,
      ]);
    }
  });
});
