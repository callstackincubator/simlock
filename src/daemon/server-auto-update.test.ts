import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { FakeNpmCli, FakeUpdaterLauncher } from "../ports/service/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { createHarness, stopTestDaemons } from "./test-server.js";

afterEach(stopTestDaemons);

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function npmWith(published: Record<string, string>, latest: string): FakeNpmCli {
  return new FakeNpmCli({
    view: [{ ok: true, output: latest }],
    globalRoot: [{ ok: true, output: "/opt" }],
    versions: [{ ok: true, value: ["0.11.0", ...Object.keys(published)] }],
    times: [{ ok: true, value: { "0.11.0": "2026-11-01T00:00:00.000Z", ...published } }],
    field: [{ ok: true, value: null }],
  });
}

describe("a lone worker with update.auto on", () => {
  async function rig(config: { auto: "latest" | "patch"; window?: string }) {
    const npm = npmWith({ "0.12.0": "2026-12-11T12:00:00.000Z" }, "0.12.0");
    const launcher = new FakeUpdaterLauncher();
    const clock = new FakeClock(NOW);
    const harness = await createHarness({
      clock,
      config: { update: config },
      update: { npm, launcher, version: "0.11.0" },
    });
    const started: unknown[] = [];
    harness.eventBus.subscribe("daemon.update-started", (envelope) => {
      started.push(envelope.payload);
    });
    return { ...harness, clock, launcher, npm, started };
  }

  it("starts the update as simlock update would at an idle moment, and daemon.update-started says automatic", async () => {
    const idle = await rig({ auto: "latest" });
    await advanceUntil(idle.clock, () => idle.launcher.launches.length > 0, {
      withinMs: DAY_MS,
      stepMs: 60_000,
    });
    expect(idle.launcher.launches).toMatchObject([
      { from: "0.11.0", to: "0.12.0", role: "worker" },
    ]);
    expect(idle.started).toEqual([
      { from: "0.11.0", to: "0.12.0", forced: false, automatic: true },
    ]);
    idle.clock.advance(60 * 60_000);
    expect(idle.launcher.launches).toHaveLength(1);
  });
});
