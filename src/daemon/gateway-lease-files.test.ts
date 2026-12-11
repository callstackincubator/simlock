import { describe, expect, it } from "vitest";

import { agentAuth, buildHarness } from "../http/test-app.js";
import { makeLease } from "../http/test-fakes.js";
import { MAX_FILE_BYTES } from "../lease-files/index.js";
import { createGatewayLeaseFiles } from "./gateway-lease-files.js";

describe("a gateway's lease files", () => {
  it("refuses a declared size over the limit of a file or a folder with 413 FILE_TOO_LARGE in that kind's words, relays nothing, and its request line names the code", async () => {
    const relayed: string[] = [];
    const rig = buildHarness({
      leaseFiles: () =>
        createGatewayLeaseFiles({
          relay: (workerId) => {
            relayed.push(workerId);
            return Promise.resolve(new Response(null, { status: 204 }));
          },
          requesterPrefix: "gw:",
        }),
    });
    rig.registry.leases = [makeLease({ id: "lse_1", ownerId: "tok_agent" })];

    const answers = [];
    for (const [path, name] of [
      ["huge.bin", "huge.bin"],
      ["huge-dir/folder", "huge-dir"],
    ] as const) {
      const response = await rig.app.request(`/v1/leases/lse_1/files/${path}`, {
        headers: { ...agentAuth, "content-length": String(MAX_FILE_BYTES + 1) },
        method: "PUT",
      });
      answers.push({ body: await response.json(), name, status: response.status });
    }

    expect(answers).toEqual([
      {
        body: {
          error: {
            code: "FILE_TOO_LARGE",
            message: "File huge.bin is over the 2 GiB limit for one file",
            name: "huge.bin",
          },
        },
        name: "huge.bin",
        status: 413,
      },
      {
        body: {
          error: {
            code: "FILE_TOO_LARGE",
            message: "Folder huge-dir is over the 2 GiB limit for one folder",
            name: "huge-dir",
          },
        },
        name: "huge-dir",
        status: 413,
      },
    ]);
    expect(relayed).toEqual([]);
    expect(rig.logSink.records.filter((record) => record.message === "request")).toEqual(
      answers.map(() =>
        expect.objectContaining({
          fields: expect.objectContaining({ code: "FILE_TOO_LARGE", status: 413 }),
        }),
      ),
    );
  });
});
