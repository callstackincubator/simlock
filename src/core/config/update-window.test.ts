import { describe, expect, it } from "vitest";
import { inWindow } from "./update-window.js";

// why: pure logic with many cases (the boundary minutes and a window across midnight), which the daemon's tick test reaches at one minute only.
describe("inWindow", () => {
  it("is open from the start minute up to, not including, the end minute, across midnight too, and always with no window", () => {
    const minutes = [119, 120, 299, 300, 1410].map((minute) => minute);
    const open = (window: string | undefined) => minutes.map((minute) => inWindow(window, minute));
    expect(open("02:00-05:00")).toEqual([false, true, true, false, false]);
    expect(open("22:00-02:00")).toEqual([true, false, false, false, true]);
    expect(open(undefined)).toEqual([true, true, true, true, true]);
  });
});
