import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { productionDeviceDataTables } from "./daemon/driver-discovery.js";
import { stateOwners } from "./daemon/main.js";
import { HISTORY_DB_NAME, HISTORY_PROJECTIONS } from "./history/index.js";
import { STATE_DB_NAME } from "./state/index.js";

interface Part {
  readonly name: string;
  readonly version: number;
}

const versionsOf = (parts: readonly Part[]): Record<string, number> =>
  Object.fromEntries(parts.map(({ name, version }) => [name, version]));

// why: an update reads this list from npm to refuse a release that cannot read the daemon's databases (ADR 0147 §8). A part that is missing or behind there lets an update stop the daemon for a release that will not start.
it("simlock.databases in package.json names every part of state.db, of both roles and all platforms, and of history.db, each at the code's version", () => {
  const { simlock } = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
  ) as { simlock: { databases?: unknown } };
  const tables = productionDeviceDataTables();
  const state = (["worker", "gateway"] as const).flatMap((role) => stateOwners(role, tables));

  expect(simlock.databases).toEqual({
    [STATE_DB_NAME]: versionsOf(state),
    [HISTORY_DB_NAME]: versionsOf(Object.values(HISTORY_PROJECTIONS)),
  });
});
