import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** why: every tracked page comes from the git index, so no page escapes by sitting in a directory the test did not name. */
const endUserDocs = execFileSync(
  "git",
  ["ls-files", "-z", "README.md", "website/src/content/docs"],
  {
    cwd: REPO_ROOT,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter((name) => /\.(?:mdx?|markdown)$/i.test(name));

type Connect = { page: string; command: string; sessionNamed: boolean };

/**
 * why: agent-device refuses `connect` to a leased remote (`connect proxy`, `connect --remote-config`)
 * unless the session is named, by `--session` or by `AGENT_DEVICE_SESSION`. A reader may start at
 * any `##` section, so a name set in an earlier section does not count.
 */
const connectsIn = (page: string, text: string): Connect[] => {
  const found: Connect[] = [];
  let inFence = false;
  let sessionSet = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      if (line.startsWith("## ")) sessionSet = false;
      continue;
    }
    const command = line.trim().replace(/^\$ /, "");
    if (/\bAGENT_DEVICE_SESSION=\S/.test(command)) sessionSet = true;
    if (/^agent-device connect\b/.test(command))
      found.push({ page, command, sessionNamed: sessionSet || /\s--session[\s=]\S/.test(command) });
  }
  return found;
};

const connects = endUserDocs.flatMap((page) =>
  connectsIn(page, readFileSync(join(REPO_ROOT, page), "utf8")),
);

describe("agent-device connect in the end-user docs", () => {
  it("names its session first, by --session or by AGENT_DEVICE_SESSION set earlier in its section", () => {
    // why: the same-Mac block passes --session; without it in the scan, a parser that found no
    // connect line at all would pass the check below.
    expect(connects).toContainEqual({
      page: "website/src/content/docs/docs/using-devices/agent-device.mdx",
      command:
        "agent-device connect --remote-config ~/.simlock/agent-device-profile.json --session s1",
      sessionNamed: true,
    });
    expect(
      connects.filter((c) => !c.sessionNamed).map(({ page, command }) => ({ page, command })),
    ).toEqual([]);
  });

  it("does not count a session named in an earlier section", () => {
    // why: a reader may start at any `##` section, so the scan resets at each heading.
    const page = "fixture.md";
    const earlier = "export AGENT_DEVICE_SESSION=a";
    const connect = "agent-device connect proxy --daemon-base-url u";
    const text = [
      "## One",
      "```sh",
      earlier,
      connect,
      "```",
      "## Two",
      "```sh",
      connect,
      "```",
    ].join("\n");
    expect(connectsIn(page, text)).toEqual([
      { page, command: connect, sessionNamed: true },
      { page, command: connect, sessionNamed: false },
    ]);
  });
});
