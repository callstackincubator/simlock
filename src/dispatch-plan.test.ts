import { spawnSync } from "node:child_process";

import { expect, it } from "vitest";

const input = {
  issue: 2593,
  environmentId: "lab",
  projectId: "repo",
  available: true,
  reconciled: true,
  worktrees: [{ name: "bug/2593", worktreePath: "/issue" }],
  generation: "first",
  profile: "openai",
  catalog: {
    environmentId: "lab",
    providers: [
      {
        driverKind: "codex",
        providerInstanceId: "codex",
        constraints: [],
        models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low"] }] }],
      },
    ],
  },
};
function plan(changes: object) {
  const out = spawnSync(process.execPath, [".agents/scripts/dispatch-plan.mjs"], {
    input: JSON.stringify({ ...input, ...changes }),
    encoding: "utf8",
    env: { ...process.env, SIMLOCK_MODEL_LOCAL: "" },
  });
  expect(out.status, out.stderr).toBe(0);
  return JSON.parse(out.stdout);
}

it("starts from main once, leaves the existing branch to the builder and refuses another host's catalog", () => {
  const launch = plan({});
  expect(launch.request.notifyOnCompletion).toBe(true);
  expect(launch.builderWorktree).toBe("/issue");
  expect(launch.action).toBe("launch");
  expect(launch.request.workspaceStrategy).toEqual({
    type: "worktree",
    baseRef: "origin/main",
    startFromOrigin: true,
  });
  expect(launch.request.clientRequestId).toBe(plan({}).request.clientRequestId);
  expect(plan({ environmentId: "other" }).action).toBe("unknown");
  expect(plan({ available: false }).action).toBe("queued");
  expect(plan({ reconciled: false }).action).toBe("unknown");
});

it("reads the completed run's handoff, distinguishes parking from merge, and preserves task ownership", () => {
  const owner = { environmentId: "lab", threadId: "original", runId: "run", status: "completed" };
  const handoff = {
    runId: "run",
    text: "Run: #2593  Merged: none  Parked: #2593 — Windows Node 26  Waiting: none\nNext: provide Windows",
  };
  expect(plan({ owner, handoff })).toMatchObject({
    action: "parked",
    reason: expect.stringContaining("Windows"),
  });
  expect(plan({ owner }).action).toBe("unknown");
  expect(plan({ owner, handoff: { ...handoff, runId: "old" } }).action).toBe("unknown");
  expect(plan({ owner, handoff, merged: true }).action).toBe("done");
  expect(plan({ owner, handoff, pending: "attempt" })).toMatchObject({
    action: "recover",
    threadId: "original",
  });
  expect(plan({ owner, handoff, pending: "attempt", environmentId: "other" }).action).toBe(
    "unknown",
  );
  expect(plan({ pending: "attempt" }).action).toBe("unknown");
});
