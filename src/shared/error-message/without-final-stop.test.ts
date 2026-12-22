import { describe, expect, it } from "vitest";

import { withoutFinalStop } from "./index.js";

describe("withoutFinalStop", () => {
  it("drops trailing whitespace and one final full stop, and keeps a `!`, a `?` or an inner stop", () => {
    const cases: readonly [string, string][] = [
      ["no stop", "no stop"],
      ["one stop.", "one stop"],
      ["one stop.\n", "one stop"],
      ["one stop.  ", "one stop"],
      ["trailing space ", "trailing space"],
      ["ellipsis...", "ellipsis.."],
      ["loud!", "loud!"],
      ["asked?", "asked?"],
      ["inner. stop", "inner. stop"],
      ["", ""],
    ];
    expect(cases.map(([text]) => withoutFinalStop(text))).toEqual(cases.map(([, kept]) => kept));
  });
});
