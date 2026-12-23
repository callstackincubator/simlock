import { spawnSync } from "node:child_process";

import { expect, it } from "vitest";

const input = {
  issue: 2593,
  parent: null,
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

it("routes a child through its feature before allocating a delivery", () => {
  expect(plan({ parent: 125 })).toMatchObject({ action: "feature", issue: 125 });
  expect(plan({ parent: undefined }).action).toBe("unknown");
});
