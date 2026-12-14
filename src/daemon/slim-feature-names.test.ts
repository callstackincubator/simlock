import { describe, expect, it } from "vitest";

import { SLIM_FEATURE_NAMES } from "../contract/slim-features/index.js";
import { SLIM_FEATURES } from "../drivers/ios/index.js";

describe("the slim feature names", () => {
  it("are the same set in the contract that validates needs and in the iOS driver that turns them off", () => {
    expect([...SLIM_FEATURE_NAMES].sort()).toEqual(SLIM_FEATURES.map((f) => f.name).sort());
  });
});
