import { resolve } from "node:path";
import { expect, it } from "vitest";
import { EventBus } from "../bus/index.js";
import { loadTestRegistry } from "../core/testing.js";
import { appleList, memorySourceDatabase, publishAppleList } from "../drivers/ios/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { FakePublishedListReader } from "../ports/http/index.js";
import { CryptoIdGenerator } from "../ports/ids/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { FakeProcessSupervisor } from "../ports/supervision/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import { discoverDrivers } from "./driver-discovery.js";
import { SIMLOCK_HOME } from "./test-main.js";

const IOS_ROOT = resolve(SIMLOCK_HOME, "devices", "ios");

function answers(command: string, args: readonly string[], stdout: string) {
  return { match: { args, command }, result: { code: 0, stderr: "", stdout } };
}

it.each([
  ["arm64", { components: [{ version: "26.5" }] }],
  ["x64", { unavailable: { code: "nothing-listed" } }],
])(
  "starts an iOS driver that offers an arm64-only runtime by the CPU of this machine: %s",
  async (hostArch, offer) => {
    const clock = new FakeClock();
    const eventBus = new EventBus(clock);
    const idGenerator = new CryptoIdGenerator();
    const publishedLists = new FakePublishedListReader();
    publishAppleList(publishedLists);
    const { drivers } = await discoverDrivers({
      clock,
      database: await memorySourceDatabase(),
      driversConfig: {},
      eventBus,
      filesystem: new MemoryFilesystem(),
      hostArch,
      hostPlatform: "darwin",
      idGenerator,
      instanceId: "instance-1",
      logger: new JsonLinesLogger({ clock, level: "debug", sink: new MemoryLogSink() }),
      processRunner: new ScriptedProcessRunner([
        answers("xcodebuild", ["-version", "-sdk", "iphonesimulator", "SDKVersion"], "26.5\n"),
        answers(
          "/usr/bin/plutil",
          ["-convert", "json", "-o", "-", "-"],
          appleList([{ architectures: ["arm64"], version: "26.5" }]),
        ),
        answers(
          "xcrun",
          ["simctl", "--set", IOS_ROOT, "list", "-j", "devicetypes", "runtimes"],
          JSON.stringify({
            devicetypes: [{ identifier: "iPhone-16", name: "iPhone 16" }],
            runtimes: [],
          }),
        ),
      ]),
      processSupervisor: new FakeProcessSupervisor(),
      publishedLists,
      registry: await loadTestRegistry({ clock, eventBus, idGenerator }),
      simlockHome: SIMLOCK_HOME,
      tcpProbe: new FakeTcpProbe(),
    });

    const ios = drivers.find(({ platform }) => platform === "ios");

    expect(await ios?.availableComponents({ signal: new AbortController().signal })).toMatchObject(
      offer,
    );
  },
);
