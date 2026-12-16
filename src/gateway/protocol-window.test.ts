import { describe, expect, it } from "vitest";
import { workerProtocolRange } from "./protocol-window.js";

// why: pure logic over the record and the gateway's range; the gateway's own wiring of it is proved through its uplink session in service-link-lifecycle.test.ts.
describe("workerProtocolRange", () => {
  it("widens the gateway's own range down to the last release's when the record is open, and offers the own range when it is closed", () => {
    const own = { min: 130, max: 130 };
    const open = {
      oldest: "0.11.0",
      protocol: { min: 121, max: 121 },
      version: "0.12.0",
    };

    expect(workerProtocolRange(open, own)).toEqual({ min: 121, max: 130 });
    expect(workerProtocolRange({ closed: "no release records it yet" }, own)).toEqual({
      min: 130,
      max: 130,
    });
  });
});
