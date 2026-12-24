import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { foldersOf, mcpCommand, reachedByName } from "./installed-command.js";
import type { CopyAccess } from "./types.js";

const ROOT = "C:\\npm\\node_modules";

async function windows(path: string, files: readonly string[], pathExtensions?: string) {
  const filesystem = new MemoryFilesystem();
  for (const file of files) {
    await filesystem.mkdirp(file.slice(0, file.lastIndexOf("\\")));
    await filesystem.writeFileAtomic(file, "");
  }
  const copy = { packageRoot: `${ROOT}\\simlock`, path, pathExtensions } as CopyAccess;
  return { copy, filesystem, hostPlatform: "win32" as const };
}

// why: no lane runs setup from npx on Windows, where npm's command is a file of its own and not a link.
describe("the simlock that a Windows shell reaches", () => {
  it("is npm's when the first match is in npm's folder, and another copy when one with any PATHEXT ending is before it", async () => {
    const npm = "C:\\npm\\simlock.cmd";
    const rows = [
      { path: "C:\\tools;C:\\npm", files: [npm], by: "installed", mcp: "simlock" },
      { path: "C:\\tools", files: [npm], by: "none", mcp: npm },
      {
        path: "C:\\tools;C:\\npm",
        files: [npm, "C:\\tools\\simlock.exe"],
        by: "other",
        mcp: npm,
      },
      {
        path: "C:\\npm;C:\\tools",
        files: [npm, "C:\\tools\\simlock.exe"],
        by: "installed",
        mcp: "simlock",
      },
      {
        path: "C:\\tools;C:\\npm",
        files: [npm, "C:\\tools\\simlock.exe"],
        ext: ".CMD",
        by: "installed",
        mcp: "simlock",
      },
      // why: a copy that npm did not install globally has no command to name.
      { path: "C:\\tools", files: ["C:\\tools\\simlock.exe"], by: "other", mcp: "simlock" },
    ];
    for (const { by, ext, files, mcp, path } of rows) {
      const machine = await windows(path, files, ext);
      const name = `${path} ${files.join(" ")} ${ext ?? ""}`;
      expect((await reachedByName(machine, foldersOf(ROOT, "win32"))).by, name).toBe(by);
      expect(await mcpCommand(machine), name).toBe(mcp);
    }
  });
});
