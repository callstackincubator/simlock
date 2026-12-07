import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
import { jailFolder, plantJailFiles, platformCalls, startSandboxed, udid } from "./test-jail.js";

const loopback = (port: number) => `com.simlock.loopback.${udid}.${String(port)}`;

describe("a sandboxed worker's port grants (ADR 0103 section 3a)", () => {
  it.each([
    {
      after: `1 grant ${loopback(8081)} A\n2 grant ${loopback(3000)} B\n3 release ${loopback(8081)}\n4 release ${loopback(3000)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 grant ${loopback(3000)} B\n`,
      name: "two port grants left: two releases, numbered after the last line",
    },
    {
      after: `1 grant ${loopback(8081)} A\n2 release ${loopback(8081)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 release ${loopback(8081)}\n`,
      name: "none left: no line",
    },
    {
      after: `1 grant ${loopback(8081)} A\n2 grant com.simlock.read.${udid} R\n3 release ${loopback(8081)}\n`,
      before: `1 grant ${loopback(8081)} A\n2 grant com.simlock.read.${udid} R\n`,
      name: "a lease-folder grant is not a port grant and stays",
    },
  ])("at start, $name", async ({ after, before }) => {
    const filesystem = new MemoryFilesystem();
    await plantJailFiles(filesystem);
    await filesystem.mkdirp(jailFolder);
    await filesystem.writeFileAtomic(join(jailFolder, "grants"), before);
    await startSandboxed(new ScriptedProcessRunner(platformCalls()), {}, filesystem);

    expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(after);
  });
});
