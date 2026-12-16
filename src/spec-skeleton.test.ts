import { describe, expect, it } from "vitest";

import { FEATURE, feature, lintTask, skeleton, swap } from "./test-spec-lint.js";

const unhandled = swap("| also reads profiles | S1 |", "| also reads profiles | — |");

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

  it("lists an Existing code row under the task whose row handles it, and no Depends on line for a task that uses no other's row", () => {
    const { stdout } = skeleton(FEATURE, "#100");

    expect(stdout).toContain(
      "- Behaviours: B1, B2\n- Stored state: S1\n- Existing code: X1\n\n### Facts\n",
    );
    expect(stdout).toMatch(/## Depends on\n\n$/);
  });

  it("leaves the lint no row id or Tests id to fix", () => {
    const { lines } = lintTask(skeleton(FEATURE, "100").stdout);

    expect(lines.filter((l) => / (Rows|Behaviours): | Tests: (line|two lines)/.test(l))).toEqual(
      [],
    );
  });

  it("names tasks as the Task cells do before they are posted", () => {
    const { stdout } = skeleton(feature(["T1", "T2"]), "T2");

    expect(stdout).toContain("- Behaviours: B3\n- Interfaces: I1\n");
    expect(stdout).toMatch(/## Depends on\n\n- T1\n$/);
  });

  it("gives an Existing code row that names no row or task to the feature's only task, and to no task of several", () => {
    expect(skeleton(unhandled(feature(["#100", "#100"])), "100").stdout).toContain(
      "- Existing code: X1\n",
    );
    expect(skeleton(unhandled(FEATURE), "100").stdout).not.toContain("Existing code: X1");
  });

  it.each([
    [
      "a task no Behaviours row names",
      "103",
      1,
      "spec-body: no Behaviours row of #200 names #103; name it in a Task cell",
    ],
    [
      "a task that is no T<n> or number",
      "second",
      2,
      "usage: spec-body.mjs task-skeleton <feature> <T<n> | issue> [--world <f>]",
    ],
  ])("refuses %s", (_name, task, status, message) => {
    expect(skeleton(FEATURE, task)).toEqual({ status, stdout: "", stderr: message });
  });
});
