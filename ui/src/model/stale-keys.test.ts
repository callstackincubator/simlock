import { describe, expect, it } from "vitest";

import { staleKeys } from "./stale-keys";

describe("a memory.pressure-changed event", () => {
  it("marks the console's workers stale, and an unrelated event does not", () => {
    expect(staleKeys("memory.pressure-changed", {})).toContainEqual(["workers"]);
    expect(staleKeys("fleet.update-halted", {})).toContainEqual(["inbox"]);
    expect(staleKeys("something.unrelated", {})).toEqual([]);
  });
});

describe("a config.changed event", () => {
  it("marks the settings read stale, and a lease.granted event does not", () => {
    expect(staleKeys("config.changed", {})).toContainEqual(["settings"]);
    expect(staleKeys("lease.granted", {})).not.toContainEqual(["settings"]);
  });
});
