import { describe, expect, it } from "vitest";

import { encodeScreenFrame, encodeScreenMeta, SCREEN_FRAME_TAG } from "./index.js";

describe("encodeScreenFrame", () => {
  it("prefixes the payload with a big-endian length that counts the tag byte", () => {
    const frame = encodeScreenFrame(SCREEN_FRAME_TAG.keyframe, new Uint8Array([9, 8, 7]));
    expect([...frame]).toEqual([0, 0, 0, 4, SCREEN_FRAME_TAG.keyframe, 9, 8, 7]);
  });

  it("writes a meta frame whose payload is the meta as JSON", () => {
    const frame = encodeScreenMeta({ codec: "h264", fps: 30, height: 720, width: 330 });
    expect(frame[4]).toBe(SCREEN_FRAME_TAG.meta);
    expect(JSON.parse(new TextDecoder().decode(frame.subarray(5)))).toEqual({
      codec: "h264",
      fps: 30,
      height: 720,
      width: 330,
    });
  });
});
