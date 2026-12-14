import { describe, expect, it } from "vitest";

import type { ComponentInstallProgress } from "../../../driver-api/index.js";
import { FakeClock } from "../../../ports/clock/index.js";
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
    const hung = backendOver(
      new ScriptedProcessRunner([inspect(TAGS[2]!, false), pull({ hangs: true })]),
    ).components!.installComponent("redroid-34", {
      onProgress: () => undefined,
      signal: stopping.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    stopping.abort();
    await expect(hung).rejects.toThrow(`docker pull ${IMAGE} was ended before it finished`);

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
});
