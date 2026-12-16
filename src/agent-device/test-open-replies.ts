import { expect } from "vitest";
import type { FakeAgentDevice } from "./testing.js";

// why: the replies are agent-device 0.22.4's, read off the wire between the CLI and a gateway on a worker whose Simlock home was `/Users/<user>/.simlock-fix-a`; only that home is rewritten here.
const home = "/Users/operator/.simlock";
const simulatorSet = `${home}/devices/ios`;
const udid = "030F4CA7-5651-4853-8F3E-2F9106E474D1";
const missing = "com.nope.missing";

const keptOpen = {
  device: "simlock-bf4c7a19-91bd-46e0-b282-857ba1e4a291",
  device_udid: udid,
  id: udid,
  kind: "simulator",
  message: "Opened: default",
  model: "iPhone 17",
  osVersion: "27.2",
  platform: "ios",
  session: "default",
  surface: "app",
  target: "mobile",
};
const opened = { ...keptOpen, ios_simulator_device_set: simulatorSet };

const diagnosticsRecord = { requestId: "3eb1765f02041d70", session: "default" };
const keptFailure = {
  code: "COMMAND_FAILED",
  diagnosticId: "mxqn32ad-2d638ada",
  diagnosticsRecord,
  hint: "The app bundle is not installed on this simulator. Run install before open.",
  message: `Simulator device failed to launch ${missing}.`,
};
const keptDetails = {
  cmd: "xcrun",
  dispatched: "unknown",
  exitCode: 4,
  processExitError: true,
  stderr: `An error was encountered processing the command (domain=FBSOpenApplicationServiceErrorDomain, code=4):\nSimulator device failed to launch ${missing}.\nUnderlying error (domain=FBSOpenApplicationServiceErrorDomain, code=4):\n\tThe request to open "${missing}" failed.`,
  stdout: "",
};
const failedOpen = {
  error: {
    code: -32000,
    data: {
      ...keptFailure,
      details: {
        ...keptDetails,
        args: ["simctl", "--set", simulatorSet, "launch", udid, missing],
      },
      logPath: `${home}/agent-device/sessions/default/request-records/3eb1765f02041d70.ndjson`,
    },
    message: keptFailure.message,
  },
  id: 3,
  jsonrpc: "2.0",
};

export interface Front {
  readonly fake: FakeAgentDevice;
  call(name: string, extra: Record<string, unknown>): Promise<Response>;
}

async function answered(
  front: Front,
  reply: unknown,
  name: string,
  extra: Record<string, unknown>,
): Promise<{ readonly text: string; readonly body: Record<string, unknown> }> {
  front.fake.failNextCommandWithStatus(200, JSON.stringify(reply));
  const text = await (await front.call(name, extra)).text();
  return { body: JSON.parse(text) as Record<string, unknown>, text };
}

// why: a standalone worker's front and a gateway's run the same cut, so both send these three replies and read them the same way.
export async function expectOpenRepliesWithoutWorkerPaths(front: Front): Promise<void> {
  const open = { positionals: ["Settings"] };
  const batch = { flags: { batchSteps: [{ command: "open", positionals: ["Settings"] }] } };

  const plain = await answered(
    front,
    { id: 1, jsonrpc: "2.0", result: { data: opened, ok: true } },
    "open",
    open,
  );
  const batched = await answered(
    front,
    {
      id: 2,
      jsonrpc: "2.0",
      result: { data: { results: [{ data: opened, ok: true, step: 1 }] }, ok: true },
    },
    "batch",
    batch,
  );
  const failed = await answered(front, failedOpen, "open", { positionals: [missing] });

  expect(plain.body["result"]).toEqual({ data: keptOpen, ok: true });
  expect(batched.body["result"]).toEqual({
    data: { results: [{ data: keptOpen, ok: true, step: 1 }] },
    ok: true,
  });
  const error = failed.body["error"] as {
    readonly data: { readonly details: { readonly args: readonly string[] } };
  };
  expect(error).toMatchObject({
    code: -32000,
    data: { ...keptFailure, details: keptDetails },
    message: keptFailure.message,
  });
  expect(error.data.details.args).toEqual(
    expect.arrayContaining(["simctl", "launch", udid, missing]),
  );
  expect(
    [plain, batched, failed].filter(({ text }) => text.includes(home)).map(({ text }) => text),
  ).toEqual([]);
}
