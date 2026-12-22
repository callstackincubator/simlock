import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "website/src/content/docs/docs/worker/monitoring.mdx",
);

function statsSample(): string[] {
  const text = readFileSync(PAGE, "utf8");
  const start = text.indexOf("```text\nUsage from ");
  return text.slice(start, text.indexOf("\n```", start + 1)).split("\n");
}

const field = (lines: readonly string[], label: string) =>
  lines
    .find((line) => line.startsWith(`  ${label}:`))
    ?.slice(`  ${label}:`.length)
    .trim();

describe("the monitoring page's stats sample", () => {
  it("counts one wait sample for each of its 214 requests, the 5 rejected with no-wait or timeout among them", () => {
    const lines = statsSample();

    expect({
      rejected: field(lines, "Rejected"),
      requests: field(lines, "Requests"),
      waitSamples: Number(/\((\d+) samples\)$/.exec(field(lines, "Wait") ?? "")?.[1]),
    }).toEqual({
      rejected: "no-wait 3, timeout 2",
      requests: "214 (209 granted, 5 rejected)",
      waitSamples: 214,
    });
  });
});
