import { describe, expect, it } from "vitest";
import { buildCliEnvironment, type CliEnvironment, runCli } from "../../../../cli/index.js";
import { OPERATIONS } from "../../../../contract/operations/index.js";
import { DriverCatalog } from "../../../../core/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../../../../ports/link/index.js";
import { FakeDaemonLauncher } from "../../../../ports/service/index.js";
import { FakeSystemStats } from "../../../../ports/stats/index.js";
import { recorded } from "../../../test-recordings.js";
import { AnsweringRunner, createDriver, listInvocation } from "../../test-index.js";

type CliClient = Awaited<ReturnType<CliEnvironment["connectAdmin"]>>;

// why: the recorded Xcode 27.2 host has two iOS 27.2 runtimes, `iOS-27-2` (24B8117) and `iOS-27-2-iPhone19-4` (24B91016s), as the Mac of #2640 has.
const recordedList = recorded("xcrun", ["simctl", "list", "-j", "devicetypes", "runtimes"]).stdout;

/** why: `simlock catalog` as a user types it, through the CLI's parser and command, against the real iOS driver reading the recorded `simctl list` through core's catalog. */
async function simlockCatalog(command: string): Promise<string> {
  const runner = new AnsweringRunner((args) =>
    args.join(" ") === listInvocation.args.join(" ") ? recordedList : "",
  );
  const catalog = new DriverCatalog([await createDriver(runner)]);
  const client: Pick<CliClient, "close" | "getCatalog"> = {
    close: async () => undefined,
    // why: parsed by the operation's output schema, as the daemon parses every answer before it is sent.
    getCatalog: async (input) =>
      OPERATIONS["catalog.get"].output.parse({
        platforms: await catalog.listCatalog(input?.platform),
      }),
  };
  let stdout = "";
  const environment = buildCliEnvironment(
    {
      clock: new FakeClock(0),
      daemonHome: { dataDirectory: "/simlock", gatewayPresent: false, role: "worker" },
      filesystem: new MemoryFilesystem(),
      homeDirectory: "/home/operator",
      hostPlatform: "darwin",
      ipc: new MemoryIpcTransport(),
      launcher: new FakeDaemonLauncher(),
      runTool: async () => ({ outcome: "not-found" }),
      stderr: { write: () => undefined },
      stdout: { write: (value) => (stdout += value) },
      systemStats: new FakeSystemStats({ cpuCount: 2, totalRamBytes: 2 ** 30 }),
      workingDirectory: "/work",
    },
    {},
  );
  const exit = await runCli(command.split(" ").slice(1), {
    ...environment,
    connectAdmin: async () => client as CliClient,
  });
  expect(exit, command).toBe(0);
  return stdout;
}

describe("simlock catalog on an iOS worker", () => {
  it.each([
    {
      command: "simlock catalog",
      listed: (stdout: string) => /^ {2}Runtimes: (.*) \(default: /m.exec(stdout)?.[1]?.split(", "),
    },
    {
      command: "simlock catalog --json",
      listed: (stdout: string) =>
        (
          JSON.parse(stdout) as { platforms: { platform: string; runtimes: string[] }[] }
        ).platforms.find((entry) => entry.platform === "ios")?.runtimes,
    },
  ])(
    "`$command` lists an iOS version once when two runtimes of that version are installed",
    async ({ command, listed }) => {
      const stdout = await simlockCatalog(command);

      expect(listed(stdout)).toEqual(["18.0", "18.4", "18.5", "26.4.1", "27.0", "27.2"]);
    },
  );
});
