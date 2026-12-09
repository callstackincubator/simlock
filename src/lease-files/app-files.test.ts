import { describe, expect, it } from "vitest";

import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem, NodeTreeArchive } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { tarOf } from "../test-support/tar.js";
import { createLeaseFiles, type LeaseAppFiles } from "./index.js";

const identity = {
  ambient: false,
  name: "agent",
  principal: "agent-1",
  role: "agent",
  via: "token",
} as const;
const grant = { grantedAt: 1, id: "ci", platform: "ios" } as const;
const lease = { deviceId: "dev-1", id: "ci" };

interface Handed {
  readonly app: string;
  readonly to: string;
  readonly archive: string;
  readonly tree: MemoryFilesystem;
}

function rig() {
  const filesystem = new MemoryFilesystem();
  const handed: Handed[] = [];
  // why: the archive is read while the driver holds it, because it is removed once the push ends.
  const appFiles: LeaseAppFiles = {
    supports: () => true,
    write: async (_grant, request) => {
      const file = await filesystem.openFile(request.archive);
      const tree = new MemoryFilesystem();
      await tree.mkdirp("/out");
      await new NodeTreeArchive(tree).unpack("/out", file.read(), { links: "refuse", strip: 0 });
      await file.close();
      handed.push({ ...request, tree });
    },
  };
  const files = createLeaseFiles({
    appFiles,
    archive: new NodeTreeArchive(filesystem),
    clock: new FakeClock(1_000),
    dataDirectory: "/data",
    diskPressureThreshold: () => 0,
    filesystem,
    findGrant: (id) => ({ ...grant, id }),
    idGenerator: { generate: () => "fixed" },
    logger: new NoopLogger(),
  });
  const putFolder = (name: string, body: BodyInit) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/folder`, { body, method: "PUT" }),
      identity,
      lease,
      name,
      "folder",
    );
  const push = (name: string, body: unknown) =>
    files.handle(
      new Request(`http://worker/v1/leases/ci/files/${name}/push`, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      identity,
      lease,
      name,
      "push",
    );
  return { files, filesystem, handed, push, putFolder };
}

describe("a push from a lease's files", () => {
  it("hands the driver an archive of the stored folder's contents, answers 200 with the name, app and path, and leaves no archive", async () => {
    const { files, filesystem, handed, push, putFolder } = rig();
    await putFolder(
      "fixtures",
      tarOf([
        { content: "A", name: "a.txt" },
        { content: "B", name: "sub/b.txt" },
      ]),
    );

    const answer = await push("fixtures", { app: "com.acme.app", to: "Documents" });

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ app: "com.acme.app", name: "fixtures", to: "Documents" });
    expect(handed).toHaveLength(1);
    expect(handed[0]?.app).toBe("com.acme.app");
    expect(handed[0]?.to).toBe("Documents");
    expect((await handed[0]?.tree.readdir("/out"))?.sort()).toEqual(["a.txt", "sub"]);
    expect(await handed[0]?.tree.readFile("/out/a.txt")).toBe("A");
    expect(await handed[0]?.tree.readFile("/out/sub/b.txt")).toBe("B");
    const folder = await files.folderOf(grant);
    expect(
      (await filesystem.readdir(folder)).filter((entry) => entry.startsWith(".upload-")),
    ).toEqual([]);
  });
});
