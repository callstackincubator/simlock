import { describe, expect, it } from "vitest";

import { FEATURE, skeleton } from "./test-spec-lint.js";

describe("spec-body.mjs task-skeleton", () => {
  it("prints the task template with Part of, the task's rows, one Tests line per Behaviours row and the task it depends on", () => {
    const { status, stdout } = skeleton(FEATURE, "102");

    expect(status).toBe(0);
    expect(stdout).toMatch(/^Part of #200\.\n\n## Scope\n/);
    expect(stdout).toContain("### Rows\n\n- Behaviours: B3\n- Interfaces: I1\n\n### Facts\n");
    expect(stdout).toContain(
      "- B3: A caller reads the profile over the socket: present; absent (today: unknown method)\n\n## Done when\n",
    );
    expect(stdout).toMatch(/## Depends on\n\n- #100\n$/);
  });
});
