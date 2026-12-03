import { describe, expect, it } from "vitest";

import { setCommand } from "./config-view";

describe("setCommand", () => {
  it("quotes a value the shell would split", () => {
    expect(setCommand("lease.defaultTtlMs", "600000")).toBe(
      "simlock config set lease.defaultTtlMs 600000",
    );
    expect(setCommand("a.b", `it's [1, 2]`)).toBe("simlock config set a.b 'it'\\''s [1, 2]'");
  });
});
