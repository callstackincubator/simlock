import { describe, expect, it } from "vitest";
import type { SimlockConfig } from "../simlock-client/client.js";
import { runCli } from "./index.js";
import { fakeClient, outputCapture } from "./test-index.js";

describe("CLI: config get on a key with no value (#2490)", () => {
  // why: the daemon's effective config leaves out a documented key that is unset and has no default.
  const effective = {
    capabilities: { "agent-device": { command: "agent-device", enabled: true } },
  } as unknown as SimlockConfig;

  const get = async (key: string) => {
    const output = outputCapture();
    const exitCode = await runCli(
      ["config", "get", key],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getConfig: async () => effective }),
      }),
    );
    const error = JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "") as unknown;
    return { error, exitCode, stdout: output.stdout };
  };

  it("does not call a documented key that is unset and has no default an unknown config key", async () => {
    const keys = [
      "capabilities.agent-device.iosRunnerIdleStopMs",
      "capabilities.agent-device.ios.teamId",
    ];

    const results = await Promise.all(keys.map(get));

    expect(results).toEqual(
      keys.map((key) => ({
        error: {
          error: {
            code: "USAGE",
            message: `No value for ${key}: it is not set and has no default, or it is not a config key`,
          },
        },
        exitCode: 2,
        stdout: "",
      })),
    );
  });
});
