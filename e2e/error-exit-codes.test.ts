import { describe, expect, it } from "vitest";

import { withDaemon, type CliResult } from "./helpers/index.js";

/**
 * why: Asserts the documented failure contract from the errors reference: exit
 * code, exactly one structured JSON line on stderr, empty stdout.
 */
function expectStructuredFailure(result: CliResult, exitCode: number, errorCode: string): void {
  expect(result.code).toBe(exitCode);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(result.stderr)).toEqual({
    error: { code: errorCode, message: expect.any(String) },
  });
}

describe("error and exit-code table", () => {
  it("an unknown command, missing lease flags, an empty --agent-id and --json on a JSON-only command -> exit 2 (USAGE)", async () => {
    const env = await withDaemon();
    const misuses = [
      ["frobnicate"],
      ["lease"],
      ["lease", "--platform", "ios", "--device", "iPhone 16", "--agent-id", ""],
      ["list", "--json"],
    ];
    for (const args of misuses) {
      expectStructuredFailure(await env.cli(args), 2, "USAGE");
    }
  });

  it("UNKNOWN_MODEL -> exit 12", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: { failures: { resolveSpec: { type: "UnknownModelError", model: "Bogus Phone" } } },
    });

    const result = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "Bogus Phone",
      "--detach",
    ]);
    expectStructuredFailure(result, 12, "UNKNOWN_MODEL");
  });

  it("RUNTIME_MISSING without --allow-download -> exit 12, and never attempts a download", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: { failures: { resolveSpec: { type: "RuntimeMissingError", osVersion: "999.0" } } },
    });
    await env.driverLog.clear();

    const result = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--os",
      "999.0",
      "--detach",
    ]);
    expectStructuredFailure(result, 12, "RUNTIME_MISSING");

    const calls = await env.driverLog.calls();
    expect(calls.some((call) => call.operation === "resolveSpec")).toBe(true);
    expect(calls.some((call) => call.operation === "provision")).toBe(false);
  });

  it("UNKNOWN_LEASE (lease renew on an unknown id) -> falls back to exit 1", async () => {
    const env = await withDaemon();
    const result = await env.cli(["lease", "renew", "lse_does-not-exist"]);
    expectStructuredFailure(result, 1, "UNKNOWN_LEASE");
  });
});
