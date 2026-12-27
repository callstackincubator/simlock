import { release, type } from "node:os";

import { describe, expect, it } from "vitest";

import { NodeHostInfo } from "./index.js";
import { ScriptedProcessRunner } from "../process/testing.js";

const SW_VERS_OUTPUT = "ProductName:\t\tmacOS\nProductVersion:\t\t15.5\nBuildVersion:\t\t24F74\n";

describe("NodeHostInfo", () => {
  it("reports the macOS product name and version from sw_vers", async () => {
    const processRunner = new ScriptedProcessRunner([
      {
        match: { args: [], command: "sw_vers" },
        result: { code: 0, stderr: "", stdout: SW_VERS_OUTPUT },
      },
    ]);

    const system = await new NodeHostInfo({
      arch: "arm64",
      platform: "darwin",
      processRunner,
    }).read();

    expect(system).toEqual({ arch: "arm64", os: "macOS", osVersion: "15.5" });
    expect(processRunner.calls[0]?.options.timeoutMs).toBeGreaterThan(0);
  });

  it("falls back to the kernel name and release when sw_vers fails", async () => {
    const processRunner = new ScriptedProcessRunner([
      {
        match: { args: [], command: "sw_vers" },
        // why: Output that would parse, so only the exit code can be what turns it away.
        result: { code: 1, stderr: "boom", stdout: SW_VERS_OUTPUT },
      },
    ]);

    const system = await new NodeHostInfo({
      arch: "arm64",
      platform: "darwin",
      processRunner,
    }).read();

    expect(system).toMatchObject({ os: type(), osVersion: release() });
  });

  it("falls back to the kernel name and release when sw_vers cannot be started", async () => {
    // why: No scripted invocation: the runner refuses to start it, as a spawn failure would.
    const system = await new NodeHostInfo({
      arch: "arm64",
      platform: "darwin",
      processRunner: new ScriptedProcessRunner([]),
    }).read();

    expect(system).toMatchObject({ os: type(), osVersion: release() });
  });

  // why: #2916: an x64 Node under Rosetta reports `x64` on an Apple silicon Mac.
  it.each([
    ["prints 1", { code: 0, stderr: "", stdout: "1\n" }, "arm64"],
    ["prints 0", { code: 0, stderr: "", stdout: "0\n" }, "x64"],
    [
      "does not know the key",
      { code: 1, stderr: "sysctl: unknown oid 'hw.optional.arm64'\n", stdout: "" },
      "x64",
    ],
    ["fails", { code: 1, stderr: "boom", stdout: "1\n" }, "x64"],
    ["cannot be started", undefined, "x64"],
  ])(
    "takes the CPU of a Mac from sysctl for an x64 Node, also when sw_vers fails: it %s",
    async (_name, result, expected) => {
      for (const swVersCode of [0, 1]) {
        const processRunner = new ScriptedProcessRunner([
          {
            match: { args: [], command: "sw_vers" },
            result: { code: swVersCode, stderr: "", stdout: SW_VERS_OUTPUT },
          },
          ...(result === undefined
            ? []
            : [{ match: { args: ["-n", "hw.optional.arm64"], command: "sysctl" }, result }]),
        ]);

        const system = await new NodeHostInfo({
          arch: "x64",
          platform: "darwin",
          processRunner,
        }).read();

        expect(system).toEqual({
          arch: expected,
          os: swVersCode === 0 ? "macOS" : type(),
          osVersion: swVersCode === 0 ? "15.5" : release(),
        });
        expect(processRunner.calls[1]?.options.timeoutMs).toBeGreaterThan(0);
      }
    },
  );

  it("runs neither sw_vers nor sysctl on another operating system", async () => {
    const processRunner = new ScriptedProcessRunner([]);

    const system = await new NodeHostInfo({
      arch: "x64",
      platform: "linux",
      processRunner,
    }).read();

    expect(system).toEqual({ arch: "x64", os: type(), osVersion: release() });
    expect(processRunner.calls).toEqual([]);
  });
});
