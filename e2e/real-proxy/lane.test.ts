import { describe, expect, it } from "vitest";

import { holdLoopbackPort } from "../helpers/port.js";
import { startGateway } from "./lane.js";

describe("the real-proxy lane's daemons", () => {
  // why: a daemon that loses its port must reject with the code `startOnFreePort` retries on, whatever its start error says.
  it("a gateway start on a taken port rejects with EADDRINUSE", async () => {
    const holder = await holdLoopbackPort();
    try {
      await expect(startGateway(holder.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await holder.release();
    }
  }, 60_000);
});
