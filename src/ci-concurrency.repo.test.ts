import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const CI = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "ci.yml");

interface Event {
  readonly event_name: string;
  readonly ref: string;
  readonly run_id: number;
  readonly pr?: number;
}

// why: GitHub evaluates `${{ }}` itself; these two lines use only `||`, `&&`, `==` and
// quoted strings, which mean the same in JavaScript once `==` is strict.
function evaluate(text: string, event: Event): unknown {
  const github = {
    workflow: "CI",
    event_name: event.event_name,
    ref: event.ref,
    run_id: event.run_id,
    // why: on a push GitHub reads `github.event.pull_request.number` as null, not an error.
    event: { pull_request: { number: event.pr ?? null } },
  };
  const one = (expression: string): unknown =>
    new Function("github", `return ${expression.replaceAll("==", "===").replaceAll("'", '"')};`)(
      github,
    );
  if (text.trim() === "true" || text.trim() === "false") return text.trim() === "true";
  const whole = /^\$\{\{(.*)\}\}$/.exec(text.trim());
  if (whole !== null) return one(whole[1] ?? "");
  return text
    .trim()
    .replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(one(expression)));
}

function concurrency(event: Event) {
  const block = /^concurrency:\n {2}group: (.+)\n {2}cancel-in-progress: (.+)$/m.exec(
    readFileSync(CI, "utf8").replaceAll("\r\n", "\n"),
  );
  if (block === null) throw new Error("ci.yml has no concurrency block of two lines");
  return { group: evaluate(block[1] ?? "", event), cancel: evaluate(block[2] ?? "", event) };
}

describe("CI concurrency (.github/workflows/ci.yml)", () => {
  it("never cancels a push run on main: each has its own group and cancels nothing", () => {
    const first = concurrency({ event_name: "push", ref: "refs/heads/main", run_id: 1 });
    const next = concurrency({ event_name: "push", ref: "refs/heads/main", run_id: 2 });

    expect(first.cancel).toBe(false);
    expect(next.cancel).toBe(false);
    expect(first.group).not.toBe(next.group);
  });

  it("cancels a pull request's superseded run: one group per pull request", () => {
    const first = concurrency({
      event_name: "pull_request",
      ref: "refs/pull/7/merge",
      run_id: 1,
      pr: 7,
    });
    const next = concurrency({
      event_name: "pull_request",
      ref: "refs/pull/7/merge",
      run_id: 2,
      pr: 7,
    });
    const other = concurrency({
      event_name: "pull_request",
      ref: "refs/pull/8/merge",
      run_id: 3,
      pr: 8,
    });

    expect(next.cancel).toBe(true);
    expect(first.group).toBe(next.group);
    expect(other.group).not.toBe(first.group);
  });
});
