import { describe, expect, it } from "vitest";

import { EventBus } from "../../../bus/index.js";
import { ComponentInstaller, DriverCatalog } from "../../../core/index.js";
import { ComponentInstallTimeoutError } from "../../../core/errors/index.js";
import { SerializedDecision } from "../../../core/domain/index.js";
import {
  BackendRejectedError,
  DiskSpaceGuard,
  type ComponentInstallProgress,
} from "../../../driver-api/index.js";
import { FakeDriver } from "../../../driver-api/testing.js";
import { MemoryFilesystem } from "../../../ports/filesystem/index.js";
import { FakeClock } from "../../../ports/clock/index.js";
import { BackendSupervisor, createAndroidPlatformDriver } from "../index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../ports/process/testing.js";
import { FakeTcpProbe } from "../../../ports/tcp/index.js";
import { createRedroidBackend } from "./index.js";

const IMAGE = "redroid/redroid:14.0.0_64only-240527";
const TAGS = [
  "12.0.0_64only-240527",
  "13.0.0_64only-240527",
  "14.0.0_64only-240527",
  "15.0.0_64only-250627",
];
const COLIMA = ["--context", "colima"];
const ABSENT = { code: 1, stderr: "Error response from daemon: No such image: x\n", stdout: "" };
const inspect = (
  tag: string,
  held: boolean,
  aim: readonly string[] = [],
): ScriptedProcessExpectation => ({
  match: {
    command: "docker",
    args: [...aim, "image", "inspect", `redroid/redroid:${tag}`, "--format", "{{.Id}} {{.Size}}"],
  },
  ...(held ? { stdoutLines: ["sha256:0a61 674553971"] } : { result: ABSENT }),
});
const pull = (
  extra: Partial<ScriptedProcessExpectation>,
  args: readonly string[] = ["pull", IMAGE],
): ScriptedProcessExpectation => ({ match: { command: "docker", args }, ...extra });

function backendOver(
  runner: ScriptedProcessRunner,
  docker: { context?: string; host?: string } = {},
) {
  const components = createRedroidBackend({
    adb: "/sdk/adb",
    adbServerPort: 5038,
    baseEnv: {},
    bootTimeoutMs: 60_000,
    clock: new FakeClock(),
    docker,
    idGenerator: { generate: () => "dev1" },
    instanceId: "0123456789abcdef",
    processRunner: runner,
    tcpProbe: new FakeTcpProbe(),
  });
  return components;
}

describe("a Redroid lease whose image is missing names redroid-<API level> to pull, and the pull reports a layer at a time and fails with the engine's words", () => {
  it("names the component for a level it knows and none for one it does not, reports the percent of layers pulled, aims the pull at the operator's context and host, pulls nothing for an image the engine holds, ends a pull its signal stops, and fails with the engine's message for a tag that is not upstream", async () => {
    const missing = () => TAGS.map((tag) => inspect(tag, false));
    const request = { model: "Pixel 8", platform: "android" } as const;
    const known = await backendOver(new ScriptedProcessRunner(missing()))
      .resolveSpec({ ...request, osVersion: "34" })
      .catch((error: unknown) => error);
    expect(known).toMatchObject({ component: "redroid-34", downloadable: true });
    const unknown = await backendOver(new ScriptedProcessRunner(missing()))
      .resolveSpec({ ...request, osVersion: "99" })
      .catch((error: unknown) => error);
    expect(unknown).toMatchObject({ component: undefined, downloadable: false });

    const progress: ComponentInstallProgress[] = [];
    const runner = new ScriptedProcessRunner([
      inspect(TAGS[2]!, false, COLIMA),
      pull(
        {
          stdoutLines: [
            "14.0.0_64only-240527: Pulling from redroid/redroid",
            "a1: Pulling fs layer",
            "b2: Pulling fs layer",
            "c3: Pulling fs layer",
            "a1: Pull complete",
            "c3: Already exists",
            "b2: Pull complete",
            `Status: Downloaded newer image for ${IMAGE}`,
          ],
        },
        [...COLIMA, "pull", IMAGE],
      ),
      inspect(TAGS[2]!, true, COLIMA),
    ]);
    const installed = await backendOver(runner, { context: "colima" }).components!.installComponent(
      "redroid-34",
      { onProgress: (next) => progress.push(next), signal: new AbortController().signal },
    );
    expect(installed.outcome).toBe("installed");
    expect(progress).toEqual([
      { percent: 33, stage: "downloading" },
      { percent: 66, stage: "downloading" },
      { percent: 100, stage: "downloading" },
    ]);

    const hosted = new ScriptedProcessRunner([
      inspect(TAGS[2]!, false),
      pull({ stdoutLines: ["Status: Downloaded"] }),
      inspect(TAGS[2]!, true),
    ]);
    await backendOver(hosted, { host: "tcp://engine:2375" }).components!.installComponent(
      "redroid-34",
      { onProgress: () => undefined, signal: new AbortController().signal },
    );
    expect(hosted.calls.find((call) => call.args[0] === "pull")?.options.env).toMatchObject({
      DOCKER_HOST: "tcp://engine:2375",
    });

    const present = new ScriptedProcessRunner([inspect(TAGS[2]!, true)]);
    await expect(
      backendOver(present).components!.installComponent("redroid-34", {
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ outcome: "already-installed" });
    expect(present.calls.some((call) => call.args[0] === "pull")).toBe(false);

    const stopping = new AbortController();
    const hungRunner = new ScriptedProcessRunner([inspect(TAGS[2]!, false), pull({ hangs: true })]);
    const hung = backendOver(hungRunner).components!.installComponent("redroid-34", {
      onProgress: () => undefined,
      signal: stopping.signal,
    });
    const settled = hung.catch((error: unknown) => error);
    for (
      let turn = 0;
      turn < 100 && !hungRunner.calls.some((call) => call.args[0] === "pull");
      turn += 1
    ) {
      await Promise.resolve();
    }
    expect(hungRunner.calls.some((call) => call.args[0] === "pull")).toBe(true);
    stopping.abort();
    expect(await settled).toMatchObject({
      message: `docker pull ${IMAGE} was ended before it finished`,
    });

    const notFound =
      'Error response from daemon: failed to resolve reference "docker.io/redroid/redroid:14.0.0_64only-240527": docker.io/redroid/redroid:14.0.0_64only-240527: not found';
    await expect(
      backendOver(
        new ScriptedProcessRunner([
          inspect(TAGS[2]!, false),
          pull({ result: { code: 1, stderr: `${notFound}\n`, stdout: "" } }),
        ]),
      ).components!.installComponent("redroid-34", {
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(`docker pull ${IMAGE} failed: ${notFound}`);
  });

  describe("through the component installer", () => {
    const timeoutMs = 60_000;
    async function settle(): Promise<void> {
      for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    }
    function installerOver(runner: ScriptedProcessRunner) {
      const clock = new FakeClock(1_000);
      const bus = new EventBus(clock);
      const installed: unknown[] = [];
      bus.subscribe("component.installed", (envelope) => installed.push(envelope.payload));
      const recorded: unknown[] = [];
      const driver = createAndroidPlatformDriver({
        backends: [{ backend: backendOver(runner), id: "redroid" }],
        phones: new FakeDriver({ availableOsVersions: [], clock, platform: "android" }),
      });
      const installer = new ComponentInstaller({
        clock,
        decisions: new SerializedDecision(),
        diskSpace: new DiskSpaceGuard(),
        drivers: new DriverCatalog([driver]),
        eventBus: bus,
        filesystem: new MemoryFilesystem(),
        registry: {
          deleteComponent: () => Promise.resolve(),
          recordComponent: (record: unknown) => {
            recorded.push(record);
            return Promise.resolve();
          },
          snapshot: { components: [], devices: [], leases: [], virtualDevices: [] },
        },
        timeoutMs,
      });
      return { clock, installed, installer, recorded };
    }
    const request = { component: "redroid-34", platform: "android" } as const;

    /** why: the engine answers no inspect, so its images are unreadable, while an SDK image 33 is installed. */
    async function unreadableEngine() {
      const clock = new FakeClock(1_000);
      const runner = new ScriptedProcessRunner([
        {
          match: {
            command: "docker",
            args: [
              "image",
              "inspect",
              `redroid/redroid:${TAGS[0]}`,
              "--format",
              "{{.Id}} {{.Size}}",
            ],
          },
          result: {
            code: 1,
            stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
            stdout: "",
          },
        },
      ]);
      const supervisor = new BackendSupervisor({
        clock,
        onRejected: () => undefined,
        starters: [{ id: "redroid", imageTags: false, start: async () => backendOver(runner) }],
      });
      await supervisor.start();
      const driver = createAndroidPlatformDriver({
        backends: [],
        phones: new FakeDriver({ availableOsVersions: ["33"], clock, platform: "android" }),
        supervisor,
      });
      const installer = new ComponentInstaller({
        clock,
        decisions: new SerializedDecision(),
        diskSpace: new DiskSpaceGuard(),
        drivers: new DriverCatalog([driver]),
        eventBus: new EventBus(clock),
        filesystem: new MemoryFilesystem(),
        registry: {
          deleteComponent: () => Promise.resolve(),
          recordComponent: () => Promise.resolve(),
          snapshot: {
            components: [
              {
                installedAt: 1_000,
                platform: "android",
                receipt: { imageId: "sha256:0a61" },
                version: "redroid-34",
              },
            ],
            devices: [],
            leases: [],
            virtualDevices: [],
          },
        },
        timeoutMs,
      });
      return { installer, supervisor };
    }

    it("lists every SDK image and leaves out only the Redroid images while the engine cannot be read, and a removal of one still rejects with the engine's failure, never as not installed", async () => {
      const listing = await unreadableEngine();
      expect((await listing.installer.list("android")).map(({ version }) => version)).toEqual([
        "33",
      ]);
      listing.supervisor.stop();

      const removal = await unreadableEngine();
      await expect(
        removal.installer.remove({
          platform: "android",
          requesterId: "tok_admin",
          version: "redroid-34",
        }),
      ).rejects.toBeInstanceOf(BackendRejectedError);
      removal.supervisor.stop();
    });

    it("pulls once for two requests of one image, records the image id and says component.installed, and fails a pull past downloads.timeoutMs with the installer's timeout error", async () => {
      const joined = new ScriptedProcessRunner([
        inspect(TAGS[2]!, false),
        inspect(TAGS[2]!, false),
        pull({ stdoutLines: ["Status: Downloaded"] }),
        inspect(TAGS[2]!, true),
      ]);
      const first = installerOver(joined);
      const both = await Promise.all([
        first.installer.install(request),
        first.installer.install(request),
      ]);

      expect(both.map((answer) => answer.version)).toEqual(["redroid-34", "redroid-34"]);
      expect(joined.calls.filter((call) => call.args[0] === "pull")).toHaveLength(1);
      expect(first.recorded).toEqual([
        {
          installedAt: 1_000,
          platform: "android",
          receipt: { imageId: "sha256:0a61" },
          version: "redroid-34",
        },
      ]);
      expect(first.installed).toEqual([
        expect.objectContaining({
          alreadyPresent: false,
          componentId: "redroid-34",
          platform: "android",
          version: "redroid-34",
        }),
      ]);

      const slow = installerOver(
        new ScriptedProcessRunner([
          inspect(TAGS[2]!, false),
          inspect(TAGS[2]!, false),
          pull({ hangs: true }),
        ]),
      );
      const late = slow.installer.install(request).catch((error: unknown) => error);
      await settle();
      slow.clock.advance(timeoutMs);
      await settle();
      expect(await late).toBeInstanceOf(ComponentInstallTimeoutError);
      expect(slow.recorded).toEqual([]);
    });
  });
});
