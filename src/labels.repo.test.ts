import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const LABELS = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "labels.json");

interface Label {
  readonly name: string;
  readonly color: string;
  readonly description: string;
}

const labels = JSON.parse(readFileSync(LABELS, "utf8")) as readonly Label[];

// why: the Labels workflow syncs this file to GitHub on every push to main. GitHub rejects the whole
// sync on the first label it refuses, so one bad entry silently leaves every later label
// uncreated.
describe(".github/labels.json", () => {
  it("defines unique labels within GitHub's limits", () => {
    for (const label of labels) {
      expect(label.name.length).toBeGreaterThan(0);
      expect(label.name.length).toBeLessThanOrEqual(50);
      expect(label.description.length).toBeLessThanOrEqual(100);
      expect(label.color).toMatch(/^[0-9a-f]{6}$/i);
    }
    const names = labels.map((label) => label.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });
});
