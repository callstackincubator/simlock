import { afterEach, describe, expect, it } from "vitest";
import { FakeClock, MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
import {
  APP_DATABASE_HEADER_BYTES,
  appDatabaseBytes,
  appDatabaseChecksum,
  appDatabaseCrcLow,
  plantBytes,
  readBytes,
} from "./testing.js";
import { deviceRoot, driverData, plantManagedDevice } from "./test-slim.js";
import {
  createDriver,
  listFixture,
  listInvocation,
  scopedRunners,
  seedUdid,
  seededDatabase,
  sourcesSimctl,
  spec,
} from "./test-index.js";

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
      match: sourcesSimctl("clone", seedUdid, driverData.name, deviceRoot),
      result: { code: 0, stderr: "", stdout: `${copyUdid}\n` },
    },
  ]);
  const filesystem = new MemoryFilesystem();
  await plantManagedDevice(filesystem);
  await plantBytes(filesystem, `${deviceRoot}/${copyUdid}/${csstore}`, options.stored);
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

describe("IosSimctlDriver copy keeps its app database", () => {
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
});
