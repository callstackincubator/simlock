import { describe, expect, it } from "vitest";
import { FakeNpmCli, type NpmJsonOutcome, type NpmOutcome } from "../ports/service/index.js";
import { pickAutoUpdate, type AutoPick, type AutoPolicy } from "./auto-update.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const agoDays = (days: number): string => new Date(NOW - days * DAY_MS).toISOString();
const none = { ok: true, value: null } as const;
const deprecated = { ok: true, value: "this release is deprecated" } as const;

interface Row {
  readonly name: string;
  readonly running: string;
  readonly policy: AutoPolicy;
  readonly published: Record<string, string>;
  readonly latest: string;
  readonly deprecations?: readonly NpmJsonOutcome[];
  readonly failure?: NpmOutcome;
  readonly picks: string | null;
  readonly lookups?: number;
}

const rows: readonly Row[] = [
  {
    name: "the newest old enough release under the latest tag",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5) },
    latest: "0.12.0",
    picks: "0.12.0",
  },
  {
    name: "an older release when the newest is too young",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5), "0.13.0": agoDays(1) },
    latest: "0.13.0",
    picks: "0.12.0",
  },
  {
    name: "nothing when the only release is deprecated",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5) },
    latest: "0.12.0",
    deprecations: [deprecated],
    picks: null,
  },
  {
    name: "nothing yet when the only release is too young",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(1) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "nothing, never a downgrade, from a prerelease newer than the latest tag",
    running: "0.12.0-rc.1",
    policy: "latest",
    published: {},
    latest: "0.11.0",
    picks: null,
  },
  {
    name: "a patch release of the running minor under patch",
    running: "0.11.0",
    policy: "patch",
    published: { "0.11.2": agoDays(4), "0.12.0": agoDays(9) },
    latest: "0.12.0",
    picks: "0.11.2",
  },
  {
    name: "nothing under patch from a prerelease or another minor",
    running: "0.11.0",
    policy: "patch",
    published: { "0.11.3-rc.1": agoDays(9), "0.12.0": agoDays(9) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "the first release that is not deprecated, after at most three lookups",
    running: "0.11.0",
    policy: "latest",
    published: {
      "0.12.0": agoDays(9),
      "0.12.1": agoDays(8),
      "0.12.2": agoDays(7),
      "0.12.3": agoDays(6),
      "0.12.4": agoDays(5),
    },
    latest: "0.12.4",
    deprecations: [deprecated, deprecated, none],
    picks: "0.12.2",
    lookups: 3,
  },
  {
    name: "nothing when the three newest releases are deprecated",
    running: "0.11.0",
    policy: "latest",
    published: {
      "0.12.0": agoDays(9),
      "0.12.1": agoDays(8),
      "0.12.2": agoDays(7),
      "0.12.3": agoDays(6),
    },
    latest: "0.12.3",
    deprecations: [deprecated],
    picks: null,
    lookups: 3,
  },
];

describe("pickAutoUpdate (ADR 0125 §2)", () => {
  it.each(rows)("picks $name", async (row) => {
    const npm = new FakeNpmCli({
      view: [row.failure ?? { ok: true, output: row.latest }],
      versions: [{ ok: true, value: [row.running, ...Object.keys(row.published)] }],
      times: [{ ok: true, value: row.published }],
      field: [...(row.deprecations ?? [none])],
    });

    const pick = await pickAutoUpdate(row.policy, row.running, 3 * DAY_MS, NOW, npm);

    expect(pick).toEqual({ ok: true, to: row.picks });
    if (row.lookups !== undefined) {
      expect(npm.calls.filter((call) => call.method === "field")).toHaveLength(row.lookups);
    }
  });

  it("answers a failed npm call as unresolved, with npm's message", async () => {
    const npm = new FakeNpmCli({
      view: [{ ok: false, message: "network down" }],
      versions: [{ ok: true, value: [] }],
      times: [{ ok: true, value: {} }],
    });

    const pick: AutoPick = await pickAutoUpdate("latest", "0.11.0", 0, NOW, npm);

    expect(pick).toEqual({
      ok: false,
      message: "could not resolve simlock@latest: network down",
    });
  });
});
