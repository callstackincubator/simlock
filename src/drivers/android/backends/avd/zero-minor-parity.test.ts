import { describe, expect, it } from "vitest";

import { zeroMinorSpelling } from "../../../../contract/grammar/index.js";
import { zeroMinorFallback } from "./system-images.js";

// why: the driver cannot import the contract, so its copy of the bare-level rule is held equal to the contract's here (architecture rule 10).
describe("zeroMinorSpelling", () => {
  it.each([
    ["37", "37.0"],
    ["37.0", undefined],
    ["37.1", undefined],
    ["", undefined],
    ["Baklava", undefined],
    [">=37", undefined],
  ])("spells %j as %j, and the Android driver's copy picks the same level", (version, spelled) => {
    expect(zeroMinorSpelling(version)).toBe(spelled);
    expect(zeroMinorFallback(version, [`${version}.0`])).toBe(spelled ?? version);
  });
});
