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

interface RigOptions {
  readonly appFiles?: false | { readonly supports: boolean };
}

function rig(options: RigOptions = {}) {
  const filesystem = new MemoryFilesystem();
  const handed: Handed[] = [];
  // why: the archive is read while the driver holds it, because it is removed once the push ends.
  const appFiles: LeaseAppFiles = {
    supports: () =>
      options.appFiles === undefined
        ? true
        : options.appFiles !== false && options.appFiles.supports,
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
    ...(options.appFiles === false ? {} : { appFiles }),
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
        body: typeof body === "string" ? body : JSON.stringify(body),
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

describe("a push's refusals", () => {
  it("answers each bad input before the driver is called, and an accepted path with a trailing slash as the path without it", async () => {
    const { filesystem, files, handed, push, putFolder } = rig();
    await putFolder("fixtures", tarOf([{ content: "A", name: "a.txt" }]));

    for (const [to, echoed] of [
      ["Documents/", "Documents"],
      [".", "."],
      ["it's/ä", "it's/ä"],
    ] as const) {
      const accepted = await push("fixtures", { app: "com.acme.app", to });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ app: "com.acme.app", name: "fixtures", to: echoed });
    }
    const acceptedCalls = handed.length;
    expect(acceptedCalls).toBe(3);

    const pathRefusal = (to: string) => `${to} is not a path inside the app's container`;
    const bodyRefusal = "The body must be JSON with app and to";
    const refused: readonly [string, unknown, number, string, string][] = [
      ["absolute path", { app: "a", to: "/tmp/x" }, 400, "BAD_REQUEST", pathRefusal("/tmp/x")],
      ["parent step", { app: "a", to: "../x" }, 400, "BAD_REQUEST", pathRefusal("../x")],
      ["inner parent step", { app: "a", to: "a/../b" }, 400, "BAD_REQUEST", pathRefusal("a/../b")],
      ["empty path", { app: "a", to: "" }, 400, "BAD_REQUEST", pathRefusal("")],
      ["control character", { app: "a", to: "a\nb" }, 400, "BAD_REQUEST", pathRefusal("a\nb")],
      [
        "path over 1024 characters",
        { app: "a", to: "d".repeat(1025) },
        400,
        "BAD_REQUEST",
        pathRefusal("d".repeat(1025)),
      ],
      [
        "app with a space",
        { app: "my app", to: "d" },
        400,
        "BAD_REQUEST",
        "my app is not an app id",
      ],
      [
        "app starting with a dash",
        { app: "-x", to: "d" },
        400,
        "BAD_REQUEST",
        "-x is not an app id",
      ],
      [
        "app over 255 characters",
        { app: "a".repeat(256), to: "d" },
        400,
        "BAD_REQUEST",
        `${"a".repeat(256)} is not an app id`,
      ],
      ["body that is no JSON", "not json", 400, "BAD_REQUEST", bodyRefusal],
      ["body without to", { app: "a" }, 400, "BAD_REQUEST", bodyRefusal],
      ["body with a number for app", { app: 1, to: "d" }, 400, "BAD_REQUEST", bodyRefusal],
      [
        "body over 16 KiB",
        { app: "a", extra: "x".repeat(16 * 1024), to: "d" },
        400,
        "BAD_REQUEST",
        bodyRefusal,
      ],
    ];
    for (const [title, body, status, code, message] of refused) {
      const answer = await push("fixtures", body);
      expect([title, answer.status, await answer.json()]).toEqual([
        title,
        status,
        { error: { code, message } },
      ]);
    }
    expect(handed).toHaveLength(acceptedCalls);

    const unknown = await push("nope", { app: "a", to: "d" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: { code: "UNKNOWN_FILE", message: "No file nope in this lease", name: "nope" },
    });
    expect((await filesystem.readdir(await files.folderOf(grant))).sort()).toEqual(["fixtures"]);
  });

  it("answers APP_FILES_UNSUPPORTED when the worker has no copy into apps or the device cannot take one", async () => {
    for (const appFiles of [false, { supports: false }] as const) {
      const { handed, push, putFolder } = rig({ appFiles });
      await putFolder("fixtures", tarOf([{ content: "A", name: "a.txt" }]));
      const answer = await push("fixtures", { app: "a", to: "d" });
      expect(answer.status).toBe(409);
      expect(await answer.json()).toEqual({
        error: {
          code: "APP_FILES_UNSUPPORTED",
          message: "App files need an iOS simulator, an Android emulator or an Android phone",
        },
      });
      expect(handed).toEqual([]);
    }
  });
});
