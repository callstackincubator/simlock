import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

const CATALOGS = ["website/src/content/docs/docs/reference/events.mdx", "docs/internal/EVENTS.md"];

/**
 * why: every initiator a producer in `src/` passes for each event, read from the code: the device
 * lifecycle's `shutdown`, `destroy` and `dispose` callers, the registry's `markDeviceMissing`,
 * `endLeaseAndMarkDeviceMissing`, `deleteQuarantined` and physical removal, the reclaim
 * coordinator's `#deleteSpent` and interrupted-reclaim recovery, and doctor's state fix.
 */
const EMITTED: Record<"device.deleted" | "device.shutdown", readonly string[]> = {
  "device.deleted": [
    "baseline-remove",
    "baseline-replaced",
    "baseline-save",
    "cleanup-reaper",
    "doctor",
    "lease-end",
    "lease-engine",
    "nuke",
    "operator",
    "quarantine",
    "quarantine-coordinator",
    "unsandboxed",
    "virtual-devices-off",
    "warm-pool-active-demand",
  ],
  "device.shutdown": [
    "baseline-remove",
    "baseline-replaced",
    "cleanup-reaper",
    "daemon-stop",
    "doctor",
    "lease-engine",
    "nuke",
    "startup-interrupted-reclaim",
    "unsandboxed",
    "virtual-devices-off",
    "warm-pool",
    "warm-pool-active-demand",
  ],
};

/** why: the text inside the parentheses that follow `initiator` in the event's table row, nested parentheses kept. */
function initiatorNote(catalog: string, event: string): string | undefined {
  const row = catalog.split("\n").find((line) => line.startsWith(`| \`${event}\` |`));
  if (row === undefined) return undefined;
  const start = /`?initiator`? \(/.exec(row);
  if (start === null) return "";
  let depth = 1;
  let end = start.index + start[0].length;
  for (; end < row.length && depth > 0; end++) {
    if (row[end] === "(") depth++;
    if (row[end] === ")") depth--;
  }
  return row.slice(start.index + start[0].length, end - 1);
}

const listedValues = (note: string) =>
  [...note.matchAll(/`([a-z]+(?:-[a-z]+)*)`/g)].map((match) => match[1] ?? "");

const productionSources = execFileSync("git", ["ls-files", "-z", "src/core", "src/leasing"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
})
  .split("\0")
  .filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !/\/test-[^/]*\.ts$/.test(name),
  )
  .map(read)
  .join("\n");

describe("the events catalogs' device initiators", () => {
  it("required of them are each a string literal under src/core and src/leasing", () => {
    const initiators = [...new Set(Object.values(EMITTED).flat())];
    expect(initiators.filter((value) => !productionSources.includes(`"${value}"`))).toEqual([]);
  });

  it("list every initiator in EMITTED for device.deleted and device.shutdown in EVENTS.md, and on the website when a row lists any", () => {
    const missing = Object.fromEntries(
      CATALOGS.flatMap((path) => {
        const catalog = read(path);
        return Object.entries(EMITTED).map(([event, emitted]) => {
          const note = initiatorNote(catalog, event);
          if (note === undefined) return [`${path} ${event}`, ["<no row>"]];
          const listed = listedValues(note);
          // why: the website may describe the field without listing values; EVENTS.md holds the full list.
          const mayListNone = path.startsWith("website/") && listed.length === 0;
          return [
            `${path} ${event}`,
            mayListNone ? [] : emitted.filter((value) => !listed.includes(value)),
          ];
        });
      }),
    );

    expect(missing).toEqual({
      "website/src/content/docs/docs/reference/events.mdx device.deleted": [],
      "website/src/content/docs/docs/reference/events.mdx device.shutdown": [],
      "docs/internal/EVENTS.md device.deleted": [],
      "docs/internal/EVENTS.md device.shutdown": [],
    });
  });
});
