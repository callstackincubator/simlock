import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startVersionCheck } from "../daemon/version-check.js";
import { FakeNpmCli, type NpmJsonOutcome } from "../ports/service/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { buildFleet } from "./test-fleet.js";
import { addWorker, memoryFile, rolloutOver } from "./test-fleet-rollout.js";

interface Release {
  readonly oldestWorker?: string;
  readonly deprecated?: boolean;
}

// why: an npm that answers each `view` of a release from a table, in whatever order the step asks.
class ReleaseTable extends FakeNpmCli {
  constructor(private readonly releases: Readonly<Record<string, Release>>) {
    super({
      view: [{ ok: true, output: Object.keys(releases).at(-1) ?? "" }],
      versions: [{ ok: true, value: Object.keys(releases) }],
      times: [
        {
          ok: true,
          value: Object.fromEntries(Object.keys(releases).map((v) => [v, "2020-01-01T00:00:00Z"])),
        },
      ],
    });
  }

  override async field(spec: string, path: string): Promise<NpmJsonOutcome> {
    const release = this.releases[spec.slice("simlock@".length)];
    if (path === "deprecated") return { ok: true, value: release?.deprecated ? "no" : null };
    return { ok: true, value: release?.oldestWorker ?? null };
  }
}

// why: the step is resolved by the gateway's daily check and kept with the pick, so the rollout reads it and never runs npm on a tick.
async function dailyCheck(
  fleet: ReturnType<typeof buildFleet>,
  gateway: string,
  releases: Readonly<Record<string, Release>>,
) {
  const check = startVersionCheck({
    npm: new ReleaseTable(releases),
    clock: fleet.clock,
    logger: new NoopLogger(),
    enabled: true,
    auto: {
      policy: "latest",
      minAgeMs: 0,
      running: gateway,
      counted: () =>
        fleet.workers
          .views()
          .filter((view) => view.connection === "connected" && !view.drained)
          .flatMap((view) => (view.version === undefined ? [] : [view.version])),
    },
  });
  onTestFinished(() => check.dispose());
  await vi.waitFor(() => expect(check.pick()).not.toBeNull());
  return check;
}

describe("the gateway's own update (ADR 0125 §6)", () => {
  it("updates itself first, once, to the step the daily check resolved, when the fleet allows", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    addWorker(fleet, "wrk_b", "0.11.0");
    const check = await dailyCheck(fleet, "0.11.0", {
      "0.12.0": { oldestWorker: "0.11.0" },
    });
    const started: string[] = [];
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      step: () => check.pick(),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: async (to) => {
          started.push(to);
          return true;
        },
      },
    });

    await rollout.tick();

    expect(started).toEqual(["0.12.0"]);
  });
});
