import { describe, expect, it } from "vitest";
import { inWindow } from "./update-window.js";

// why: pure logic with many cases (the boundary minutes and a window across midnight), which the daemon's tick test reaches at one minute only.
describe("inWindow", () => {
  it("is open from the start minute up to, not including, the end minute, across midnight too, and always with no window", () => {
    const minutes = [119, 120, 149, 150, 299, 300, 314, 315, 1319, 1320, 1410];
    const open = (window: string | undefined) => minutes.map((minute) => inWindow(window, minute));
    expect(open("02:00-05:00")).toEqual([
      false,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(open("02:30-05:15")).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(open("22:00-02:00")).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(open(undefined)).toEqual(minutes.map(() => true));
  });
});
