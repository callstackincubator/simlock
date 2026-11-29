import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const GUARD = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "tool-guard.mjs",
);

function asSubAgent(command: string) {
  const result = spawnSync("node", [GUARD], {
    input: JSON.stringify({
      tool_name: "Bash",
      tool_input: { command, timeout: 600000 },
      agent_id: "a1",
      agent_type: "implementer",
    }),
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

// why: `fast-track-review` is the hold on an outsider's bug (delivery rule 17); a sub-agent that
// could remove it would let that fix merge with no person reading it.
describe("tool-guard.mjs and fast-track-review", () => {
  it.each([
    "gh issue edit 5 --remove-label fast-track-review",
    "gh issue edit 5 --add-label bug:blocked --remove-label bug:ready,fast-track-review",
    "gh pr edit 9 --remove-label fast-track-review",
    "gh api -X DELETE repos/o/r/issues/5/labels/fast-track-review",
    "gh api --method DELETE repos/o/r/issues/5/labels/fast-track-review",
    "gh api --method PUT repos/o/r/issues/5/labels -f labels[]=bug:blocked",
    "gh api -X PATCH repos/o/r/issues/5 -f labels[]=bug:ready",
    "gh label delete fast-track-review --yes",
    "gh api -X DELETE repos/o/r/labels/fast-track-review",
    "gh label edit fast-track-review --name x",
    `gh api graphql -f query='mutation { removeLabelsFromLabelable(input: { labelableId: "I_5", labelIds: ["LA_review"] }) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { clearLabelsFromLabelable(input: { labelableId: "I_5" }) { clientMutationId } }'`,
  ])("refuses a sub-agent that lifts the outsider hold: %s", (command) => {
    const result = asSubAgent(command);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "never removes, replaces or renames `fast-track` or `fast-track-review`",
    );
  });
});
