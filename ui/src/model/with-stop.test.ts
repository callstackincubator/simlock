import { describe, expect, it } from "vitest";

import { withStop } from "./with-stop";

describe("withStop", () => {
  it("drops trailing whitespace and adds a `.` only after text that ends with no `.`, `!` or `?`", () => {
    const cases: readonly [string, string][] = [
      ["no stop", "no stop."],
      ["no stop \n", "no stop."],
      ["one stop.", "one stop."],
      ["one stop.  \n", "one stop."],
      ["loud!", "loud!"],
      ["asked?", "asked?"],
      ["inner. stop", "inner. stop."],
      ["", "."],
    ];
    expect(cases.map(([text]) => withStop(text))).toEqual(cases.map(([, ended]) => ended));
  });
});
