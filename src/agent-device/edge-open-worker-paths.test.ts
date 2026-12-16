import { describe, it } from "vitest";
import { expectOpenRepliesWithoutWorkerPaths } from "./test-open-replies.js";
import { command, granted, hex, setUp } from "./test-support.js";

describe("an `open` reply through a standalone worker's front", () => {
  it("an iOS `open` reply, a `batch` with an `open` step and a failed `open`'s error reach the lease holder without the worker's simulator set or agent-device log path, every other field as agent-device sent it", async () => {
    const rig = await setUp();
    await granted(rig, 1);

    await expectOpenRepliesWithoutWorkerPaths({
      call: (name, extra) => command(rig, name, 1, {}, { ...extra, meta: { leaseId: hex(1) } }),
      fake: rig.fake,
    });
  });
});
