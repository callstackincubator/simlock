import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { AttachedMap } from "./attached-map.js";
import type { FrontContext } from "./context.js";
import { FrontMap } from "./front-map.js";

const clock = new FakeClock(0);
const base = {
  clock,
  map: new FrontMap(clock),
  scoped: { leaseId: "lse_1", ownerMap: new FrontMap(clock) },
} as unknown as FrontContext;
const grant = { grantedAt: 1_000, handoverId: "hov_1", leaseId: "lse_1" };

// why: a lease's end leaves no call that could read its entry, since the credential is refused after, so the map's own state is the only place the entry shows.
describe("the attached map", () => {
  it("drops the entry of the grant that ended and no other: the same lease id granted again keeps its own", () => {
    const map = new AttachedMap();
    const first = map.begin(base, grant);
    const again = { ...grant, grantedAt: 2_000 };
    const second = map.begin(base, again);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(map.begin(base, grant)).toBeUndefined();

    map.forget(grant.leaseId, grant.grantedAt);

    expect(map.get(grant)).toBeUndefined();
    expect(map.get(again)).toBe(second);
    expect(map.begin(base, grant)).toBeDefined();
  });

  it("drops an entry only for the open that made it: a late reply of an earlier open leaves the newer open's entry", () => {
    const map = new AttachedMap();
    const earlier = map.begin(base, grant);
    map.drop(grant, earlier?.scoped as never);
    const newer = map.begin(base, grant);

    map.drop(grant, earlier?.scoped as never);

    expect(map.get(grant)).toBe(newer);
    map.drop(grant, newer?.scoped as never);
    expect(map.get(grant)).toBeUndefined();
  });
});
