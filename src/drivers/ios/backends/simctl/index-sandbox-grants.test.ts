import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import {
  FakeTcpListenerFactory,
  FakeTcpProbe,
  FakeTcpStreamConnector,
} from "../../../../ports/tcp/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../../ports/process/testing.js";
import { FakeProcessTable } from "../../../../ports/supervision/index.js";
import {
  bootScript,
  catalogListed,
  checkCall,
  deviceFolder,
  done,
  jailDirectory,
  jailFolder,
  launchdProgram,
  lsofCalls,
  plantBootFiles,
  plantJailFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  udid,
} from "../../test-jail.js";
import { RecordingLogger } from "../../test-index.js";
import { driverData, simctl } from "../../test-slim.js";

const loopback = (port: number) => `com.simlock.loopback.${udid}.${String(port)}`;
const device = { address: udid, deviceId: udid, driverData, physical: false } as const;
const listed = {
  match: simctl("list", "-j", "devices"),
  result: done(
    JSON.stringify({
      devices: { [driverData.runtimeId]: [{ name: "one", state: "Booted", udid }] },
    }),
  ),
};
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

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's port grants (ADR 0103 section 6)",
  () => {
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
        ...bootScript({ renames: false, lsof: "none" }).slice(platformCalls().length),
        lsofCalls(510),
        checkCall(0, "", 510, 511),
        issueCall(filesystem, 8081, 510, "AGAIN"),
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
      table.set([
        ...rootsAt(510),
        { command: "/System/backboardd", cpuSeconds: 0, pid: 511, ppid: 510 },
      ]);

      await driver.makeReady(device, recover);

      expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(
        `1 grant ${loopback(8081)} AGAIN\n`,
      );
      expect(
        runner.calls.filter(({ args }) => args[0] === "issue").map(({ args }) => args.slice(1)),
      ).toEqual([
        ["generic", loopback(8081), "500"],
        ["generic", loopback(3000), "500"],
        ["generic", loopback(8081), "510"],
      ]);
      await first?.close();
    });

    // why: a boot simlock did not make (`launchctl reboot` from inside the simulator, agent-device's own boot) gives the simulator a new root `launchd_sim`; the health monitor's next `listManaged` is where the driver finds it.
    function rootsAt(...pids: readonly number[]) {
      return pids.map((pid) => ({
        command: `${launchdProgram} ${join(deviceFolder, "data/var/run/launchd_bootstrap.plist")}`,
        cpuSeconds: 0,
        pid,
        ppid: 1,
      }));
    }

    async function booted(
      open: boolean | readonly number[],
      afterwards: (filesystem: MemoryFilesystem) => readonly ScriptedProcessExpectation[],
      logger: RecordingLogger = new RecordingLogger(),
    ) {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const ports = open === true ? [8081] : open === false ? [] : open;
      const runner = new ScriptedProcessRunner([
        ...bootScript(),
        ...ports.map((port) => issueCall(filesystem, port, 500, `OPEN${String(port)}`)),
        ...afterwards(filesystem),
      ]);
      const driver = await startSandboxed(
        runner,
        {
          logger,
          processTable: table,
          tcpListener: new FakeTcpListenerFactory(),
          tcpProbe: new FakeTcpProbe(),
          tcpStreamConnector: new FakeTcpStreamConnector(),
        },
        filesystem,
      );
      await driver.makeReady(device, { mode: "full", purpose: "prepare" });
      for (const port of ports) {
        await driver.deviceTcp?.reverse(device, port, new AbortController().signal);
      }
      const restart = (pid: number) =>
        table.set([
          ...rootsAt(pid),
          { command: "/System/backboardd", cpuSeconds: 0, pid: pid + 1, ppid: pid },
        ]);
      return { driver, filesystem, restart };
    }

    const tick = (pid: number, check = checkCall(0, "", pid, pid + 1)) => [
      listed,
      catalogListed(),
      lsofCalls(pid),
      check,
    ];

    it("when listManaged finds a new root launchd_sim that passes the check, it records its pid and grants each open reverse tunnel again, once", async () => {
      const world = await booted(true, (filesystem) => [
        ...tick(500, checkCall()),
        ...tick(510),
        issueCall(filesystem, 8081, 510, "NEW"),
        ...tick(510),
      ]);
      const grants = () => world.filesystem.readFile(join(jailFolder, "grants"));
      const before = await grants();

      await world.driver.listManaged();
      expect(await grants()).toBe(before);
      expect(world.driver.jailRootPid(udid)).toBe(500);

      world.restart(510);
      await world.driver.listManaged();
      expect(world.driver.jailRootPid(udid)).toBe(510);
      expect(await grants()).toBe(`${before}2 grant ${loopback(8081)} NEW\n`);

      await world.driver.listManaged();
      expect(await grants()).toBe(`${before}2 grant ${loopback(8081)} NEW\n`);
    });

    // why: the jail's `issue` for the second grant of a tunnel, refused, so the library never sees a line.
    const refusedIssue = (pid: number): ScriptedProcessExpectation => ({
      match: {
        command: join(jailDirectory, "simlock-jail"),
        args: ["issue", "generic", loopback(8081), String(pid)],
      },
      result: done("", 1, "simlock-jail: refused\n"),
    });

    it.each([
      {
        name: "a recovery boot",
        script: (filesystem: MemoryFilesystem) => [
          ...bootScript({ renames: false, lsof: "none" }).slice(platformCalls().length),
          lsofCalls(510),
          checkCall(0, "", 510, 511),
          refusedIssue(510),
          issueCall(filesystem, 3000, 510, "AGAIN"),
        ],
        run: async (world: Awaited<ReturnType<typeof booted>>) => {
          world.restart(510);
          await world.driver.makeReady(device, recover);
        },
      },
      {
        name: "a reboot the health monitor finds",
        script: (filesystem: MemoryFilesystem) => [
          ...tick(510),
          refusedIssue(510),
          issueCall(filesystem, 3000, 510, "AGAIN"),
        ],
        run: async (world: Awaited<ReturnType<typeof booted>>) => {
          world.restart(510);
          await world.driver.listManaged();
        },
      },
    ])(
      "after $name, a grant that cannot be issued again is logged, the other open tunnels still get theirs, and the call succeeds",
      async ({ run, script }) => {
        const logger = new RecordingLogger();
        const world = await booted([8081, 3000], script, logger);

        await run(world);

        expect(logger.warnings).toEqual([
          `could not grant port 8081 of the open tunnels of ${udid} again: the sandbox could not issue the grant: simlock-jail: refused`,
        ]);
        expect(await world.filesystem.readFile(join(jailFolder, "grants"))).toContain(
          `grant ${loopback(3000)} AGAIN\n`,
        );
      },
    );

    it("two reverse tunnels opened at once take different line numbers in the grants file", async () => {
      const world = await booted(false, (filesystem) => [
        issueCall(filesystem, 8081, 500, "FIRST"),
        issueCall(filesystem, 3000, 500, "SECOND"),
      ]);
      const signal = new AbortController().signal;

      await Promise.all([
        world.driver.deviceTcp?.reverse(device, 8081, signal),
        world.driver.deviceTcp?.reverse(device, 3000, signal),
      ]);

      const lines = (await world.filesystem.readFile(join(jailFolder, "grants")))
        .split("\n")
        .filter((line) => line !== "");
      expect(lines.map((line) => line.split(" ")[0])).toEqual(["1", "2"]);
      expect(lines.map((line) => line.split(" ")[2]).sort()).toEqual(
        [loopback(3000), loopback(8081)].sort(),
      );
    });

    it.each([
      {
        name: "its check fails",
        open: true,
        check: checkCall(1, "simlock-jail: not sandboxed: 511\n", 510, 511),
        pid: 500,
      },
      { name: "no tunnel is open", open: false, check: checkCall(0, "", 510, 511), pid: 510 },
    ])(
      "a new root launchd_sim whose $name: no grant line, and a failed check keeps the old pid",
      async ({ check, open, pid }) => {
        const world = await booted(open, () => tick(510, check));
        const before = await world.filesystem.readFile(join(jailFolder, "grants"));

        world.restart(510);
        await world.driver.listManaged();

        expect(await world.filesystem.readFile(join(jailFolder, "grants"))).toBe(before);
        expect(world.driver.jailRootPid(udid)).toBe(pid);
      },
    );
  },
);
