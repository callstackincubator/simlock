import { describe, expect, it } from "vitest";

import type { VirtualDriverDevice, VirtualSpec } from "../../../driver-api/index.js";
import { FakeClock } from "../../../ports/clock/index.js";
import { ScriptedProcessRunner } from "../../../ports/process/testing.js";
import { FakeTcpProbe } from "../../../ports/tcp/index.js";
import { createRedroidBackend } from "./index.js";

const spec: VirtualSpec = {
  backend: "redroid",
  model: "Pixel 8",
  osVersion: "34",
  physical: false,
  platform: "android",
};

function backendOver(runner: ScriptedProcessRunner, probe = new FakeTcpProbe()) {
  return createRedroidBackend({
    adb: "/sdk/adb",
    adbServerPort: 5038,
    baseEnv: {},
    bootTimeoutMs: 60_000,
    clock: new FakeClock(),
    docker: {},
    idGenerator: { generate: () => "dev1" },
    instanceId: "0123456789abcdef",
    processRunner: runner,
    tcpProbe: probe,
  });
}

const LIST_FORMAT = '{{.Names}} {{.State}} {{.Label "simlock.device"}} {{.Label "simlock.port"}}';
const CONTAINER = "simlock-01234567-dev1";
const IMAGE = "redroid/redroid:14.0.0_64only-240527";
const SERIAL = "127.0.0.1:5700";

describe("an agent leases Redroid: simlock takes a free port of the range, creates a labelled container, starts it, connects adb on simlock's server and waits for boot, then grants serial 127.0.0.1:<port>", () => {
  it("grants the first free port of the range as the serial, with the container created and started and adb connected before the boot is read", async () => {
    const runner = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["ps", "-a", "--filter", "label=simlock.backend=redroid", "--format", LIST_FORMAT],
        },
      },
      {
        match: { command: "docker", args: [/^create$/, ...Array<RegExp>(17).fill(/.*/)] },
        stdoutLines: ["c0ffee"],
      },
      { match: { command: "docker", args: ["start", CONTAINER] }, stdoutLines: [CONTAINER] },
      {
        match: { command: "/sdk/adb", args: ["connect", SERIAL] },
        stdoutLines: [`connected to ${SERIAL}`],
      },
      {
        match: {
          command: "/sdk/adb",
          args: ["-s", SERIAL, "shell", "getprop", "sys.boot_completed"],
        },
        stdoutLines: ["1"],
      },
    ]);
    const backend = backendOver(runner);

    const created = await backend.provision(spec);
    const ready = await backend.makeReady(created as VirtualDriverDevice, {
      mode: "full",
      purpose: "prepare",
    });

    expect(ready.address).toBe(SERIAL);
    expect(runner.calls.map((call) => call.args)).toContainEqual([
      "create",
      "--name",
      CONTAINER,
      "--privileged",
      "--label",
      "simlock.instance=0123456789abcdef",
      "--label",
      "simlock.backend=redroid",
      "--label",
      "simlock.device=dev1",
      "--label",
      "simlock.port=5700",
      "-p",
      "127.0.0.1:5700:5555",
      IMAGE,
      "androidboot.redroid_width=1080",
      "androidboot.redroid_height=2400",
      "androidboot.redroid_dpi=420",
    ]);
    const adbCalls = runner.calls.filter((call) => call.command === "/sdk/adb");
    expect(adbCalls.map((call) => call.options.env?.ANDROID_ADB_SERVER_PORT)).toEqual([
      "5038",
      "5038",
    ]);
  });
});

describe("a Redroid port is taken only when nothing holds it", () => {
  const psRow = (name: string, port: number) => `${name} running other${port} ${port}`;

  it("skips a port a program listens on and one a container of any instance holds, and refuses a full range", async () => {
    const attempts = [
      { held: [], listening: [5700], expected: 5701 },
      {
        held: [psRow("simlock-ffffffff-x", 5700), psRow("simlock-ffffffff-y", 5701)],
        listening: [5702],
        expected: 5703,
      },
    ];
    for (const attempt of attempts) {
      const runner = new ScriptedProcessRunner([
        {
          match: {
            command: "docker",
            args: [
              "ps",
              "-a",
              "--filter",
              "label=simlock.backend=redroid",
              "--format",
              LIST_FORMAT,
            ],
          },
          stdoutLines: attempt.held,
        },
        {
          match: { command: "docker", args: [/^create$/, ...Array<RegExp>(17).fill(/.*/)] },
          stdoutLines: ["c0ffee"],
        },
      ]);

      const created = await backendOver(runner, new FakeTcpProbe(attempt.listening)).provision(
        spec,
      );

      expect(created.address).toBe(`127.0.0.1:${attempt.expected}`);
    }

    const everyPort = Array.from({ length: 100 }, (_, index) =>
      psRow(`simlock-ffffffff-${index}`, 5700 + index),
    );
    const full = new ScriptedProcessRunner([
      {
        match: {
          command: "docker",
          args: ["ps", "-a", "--filter", "label=simlock.backend=redroid", "--format", LIST_FORMAT],
        },
        stdoutLines: everyPort,
      },
    ]);

    await expect(backendOver(full).provision(spec)).rejects.toThrow(
      "No free Redroid port in 5700-5799",
    );
  });
});
