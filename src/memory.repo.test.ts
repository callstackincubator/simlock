import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * why: documentation rule 12 (`docs/internal/agent-rules/documentation.md`): a note is read by
 * sessions that cannot ask its author, so a stale path or a list that outgrew its cap fails here.
 */
describe("the notes under .agents/memory/", () => {
  it("pass the check notes.mjs runs on them", () => {
    const run = spawnSync(
      process.execPath,
      [join(REPO_ROOT, ".agents", "scripts", "notes.mjs"), "--check"],
      { encoding: "utf8" },
    );

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
