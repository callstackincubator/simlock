import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  FakeProcessTable,
  FakeTcpListenerFactory,
  FakeTcpProbe,
  FakeTcpStreamConnector,
  MemoryFilesystem,
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/index.js";
import {
  bootScript,
  done,
  jailDirectory,
  jailFolder,
  plantBootFiles,
  plantJailFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  udid,
} from "./test-jail.js";
import { driverData } from "./test-slim.js";

const loopback = (port: number) => `com.simlock.loopback.${udid}.${String(port)}`;
const device = { address: udid, deviceId: udid, driverData, physical: false } as const;
const recover = { mode: "full", purpose: "recover" } as const;

// why: the jail's `issue` as the daemon runs it, and the library in the simulator answering at once by writing the acknowledgement the driver reads.
function issueCall(
  filesystem: MemoryFilesystem,
  port: number,
  pid: number,
  token: string,
): ScriptedProcessExpectation {
  return {
    match: {
      command: join(jailDirectory, "simlock-jail"),
      args: ["issue", "generic", loopback(port), String(pid)],
    },
    onSpawn: async () => {
      await filesystem.writeFileAtomic(join(jailFolder, "ack"), "99\n");
    },
    result: done(`${token}\n`),
  };
}

describe("a sandboxed worker's port grants (ADR 0103 section 3a)", () => {
  it.each([
    {
      after: `1 grant ${loopback(8081)} A\n2 grant ${loopback(3000)} B\n3 release ${loopback(8081)}\n4 release ${loopback(3000)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 grant ${loopback(3000)} B\n`,
      name: "two port grants left: two releases, numbered after the last line",
    },
    {
      after: `1 grant ${loopback(8081)} A\n2 release ${loopback(8081)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 release ${loopback(8081)}\n`,
      name: "none left: no line",
    },
    {
      after: `1 grant ${loopback(8081)} A\n2 grant com.simlock.read.${udid} R\n3 release ${loopback(8081)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 grant com.simlock.read.${udid} R\n`,
      name: "a lease-folder grant is not a port grant and stays",
    },
  ])("at start, $name", async ({ after, before }) => {
    const filesystem = new MemoryFilesystem();
    await plantJailFiles(filesystem);
    await filesystem.mkdirp(jailFolder);
    await filesystem.writeFileAtomic(join(jailFolder, "grants"), before);
    await startSandboxed(new ScriptedProcessRunner(platformCalls()), {}, filesystem);

    expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(after);
  });

  it("after a recovery boot, a grant for each reverse tunnel still open is issued again, bound to the new boot", async () => {
    const filesystem = new MemoryFilesystem();
    await plantBootFiles(filesystem);
    const table = new FakeProcessTable();
    plantProcesses(table);
    const runner = new ScriptedProcessRunner([
      ...bootScript(),
      issueCall(filesystem, 8081, 500, "FIRST"),
      issueCall(filesystem, 3000, 500, "SECOND"),
      ...bootScript({ renames: false }).slice(platformCalls().length),
      issueCall(filesystem, 8081, 500, "AGAIN"),
    ]);
    const driver = await startSandboxed(
      runner,
      {
        processTable: table,
        tcpListener: new FakeTcpListenerFactory(),
        tcpProbe: new FakeTcpProbe(),
        tcpStreamConnector: new FakeTcpStreamConnector(),
      },
      filesystem,
    );
    await driver.makeReady(device, { mode: "full", purpose: "prepare" });
    const signal = new AbortController().signal;
    const first = await driver.deviceTcp?.reverse(device, 8081, signal);
    const second = await driver.deviceTcp?.reverse(device, 3000, signal);
    await second?.close();

    await driver.makeReady(device, recover);

    expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(
      `1 grant ${loopback(8081)} AGAIN\n`,
    );
    await first?.close();
  });
});
