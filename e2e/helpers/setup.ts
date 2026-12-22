import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

import { beforeAll, type RunnerTask } from "vitest";

import { REPO_ROOT } from "./repo-root.js";

// why: the fast project also collects slow files, with their tests filtered out.
function selected(task: RunnerTask): boolean {
  if (task.mode === "skip" || task.mode === "todo") return false;
  return task.type === "suite" ? task.tasks.some(selected) : true;
}

// oxlint-disable-next-line no-empty-pattern -- Vitest requires destructuring to access the suite in the second argument.
beforeAll(({}, suite) => {
  if (!basename(suite.file.filepath).startsWith("slow-") || !selected(suite)) return;
  const lane = join(REPO_ROOT, "scripts/slow-e2e.sh");
  if (spawnSync(lane, ["verify"], { cwd: REPO_ROOT }).status !== 0) {
    throw new Error("Real devices require a reservation. Run scripts/slow-e2e.sh <test files>.");
  }
});

// why: Fails fast with an actionable message instead of a confusing ENOENT from the first
// spawned `node dist/cli/main.js` if someone runs `vitest run --project e2e` directly
// without going through `pnpm run test:e2e` (which builds first).
const requiredBuildOutputs = [
  "dist/cli/main.js",
  "dist/daemon/main.js",
  "dist/mcp/main.js",
  "dist/e2e/index.js",
];

for (const relativePath of requiredBuildOutputs) {
  if (!existsSync(join(REPO_ROOT, relativePath))) {
    throw new Error(
      `e2e setup: missing build output ${relativePath}. Run \`pnpm run build && pnpm run build:e2e\` ` +
        "(or use `pnpm run test:e2e`, which does this for you) before running the e2e project.",
    );
  }
}
