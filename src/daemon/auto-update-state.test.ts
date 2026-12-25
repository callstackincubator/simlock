import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { createAutoUpdateFile } from "./auto-update-state.js";

describe("the stored automatic-update record", () => {
  it("keeps a halt that names a worker id of the accepted 128 characters, as written", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/data");
    const file = createAutoUpdateFile(filesystem, "/data", new NoopLogger());
    const halted = {
      to: "0.12.0",
      workerId: "w".repeat(128),
      reason: "worker-failed" as const,
      message: "worker failed to update",
      at: 1,
    };

    await file.write({ halted, paused: true });

    expect(await file.read()).toEqual({ halted, paused: true });
  });
});
