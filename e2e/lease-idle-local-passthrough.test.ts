import { describe, expect, it } from "vitest";

import { withDaemon, type TestEnv } from "./helpers/index.js";

// why: the lane runs under whatever agent session started it; each command here names its own identity, and an empty session id counts as none.
const NO_SESSION = {
  CLAUDE_CODE_SESSION_ID: "",
  CODEX_SESSION_ID: "",
  PI_SESSION_ID: "",
  SIMLOCK_AGENT_ID: undefined,
} as const;

const LEASE = ["lease", "--platform", "ios", "--device", "iPhone 16", "--os", "18.4"] as const;

interface LeaseCase {
  readonly name: string;
  readonly lease: { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv };
  readonly passthroughEnv: NodeJS.ProcessEnv;
}

const CASES: readonly LeaseCase[] = [
  // why: the control, which passes today: the same observation sees a hold when the requester is an agent session.
  {
    name: "a lease taken in an agent session, used in the same session",
    lease: { args: [], env: { ...NO_SESSION, CLAUDE_CODE_SESSION_ID: "s2" } },
    passthroughEnv: { ...NO_SESSION, CLAUDE_CODE_SESSION_ID: "s2" },
  },
  {
    name: "a lease taken with --agent-id outside an agent session, used with SIMLOCK_AGENT_ID set to that id",
    lease: { args: ["--agent-id", "rc19"], env: NO_SESSION },
    passthroughEnv: { ...NO_SESSION, SIMLOCK_AGENT_ID: "rc19" },
  },
  {
    name: "a lease taken with --agent-id inside an agent session, used with SIMLOCK_AGENT_ID set to that id",
    lease: { args: ["--agent-id", "rc19"], env: { ...NO_SESSION, CLAUDE_CODE_SESSION_ID: "s1" } },
    passthroughEnv: { ...NO_SESSION, SIMLOCK_AGENT_ID: "rc19" },
  },
  {
    name: "a lease held by a requester with no session id and no SIMLOCK_AGENT_ID, used from another shell",
    lease: { args: [], env: NO_SESSION },
    passthroughEnv: NO_SESSION,
  },
];

async function leaseRecords(env: TestEnv): Promise<readonly { id: string; lastUsedAt?: number }[]> {
  const listed = await env.cli(["list", "--leases"]);
  expect(listed.code).toBe(0);
  return listed.json as { id: string; lastUsedAt?: number }[];
}

/**
 * why: #2116. The leases page says a local `simlock simctl` or `simlock adb` on a worker counts as
 * use of a lease, with no condition; the idle limit, on by default, ends a lease nothing uses. Each
 * case holds one lease and runs one local passthrough in another process; the lease must then show
 * a `lastUsedAt` from the time that command ran.
 */
describe("a local passthrough on a worker counts as use of the requester's lease (#2116)", () => {
  it.each(CASES)("$name", async ({ lease, passthroughEnv }) => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] },
    });
    const held = env.cliBackground([...LEASE, ...lease.args], { env: lease.env });
    try {
      const grant = JSON.parse(await held.firstStdoutLine()) as { lease: { id: string } };
      const [before] = await leaseRecords(env);
      expect(before).toMatchObject({ id: grant.lease.id });
      expect(before?.lastUsedAt).toBeUndefined();

      const startedAt = Date.now();
      const passthrough = await env.cli(["simctl", "list", "devices"], { env: passthroughEnv });
      const endedAt = Date.now();
      expect(passthrough.code).toBe(0);

      const [after] = await leaseRecords(env);
      expect(after, "the lease after the passthrough").toMatchObject({
        id: grant.lease.id,
        lastUsedAt: expect.any(Number),
      });
      expect(after?.lastUsedAt).toBeGreaterThanOrEqual(startedAt);
      expect(after?.lastUsedAt).toBeLessThanOrEqual(endedAt);
    } finally {
      held.kill("SIGTERM");
      await held.waitForExit();
    }
  });
});
