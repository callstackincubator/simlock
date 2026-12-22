import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "website/src/content/docs/docs/using-devices/agent-device.mdx",
);

const ASIDE_OPEN = '<Aside type="caution" title="After an agent-device or Simlock restart">';

function aside(text: string): string {
  const start = text.indexOf(ASIDE_OPEN);
  const end = text.indexOf("</Aside>", start);
  return start === -1 || end === -1 ? "" : text.slice(start + ASIDE_OPEN.length, end);
}

describe("the agent-device page's restart aside on retainOnClose (#2614)", () => {
  it("says a retainOnClose lease keeps its flag when agent-device restarts alone, and no longer says it loses the flag across a restart", () => {
    const text = aside(readFileSync(PAGE, "utf8")).replace(/\s+/g, " ");

    expect({
      asideFound: text !== "",
      noUnqualifiedLossAcrossAnyRestart: !text.includes("loses that flag across a restart."),
      keptWhenAgentDeviceRestartsAlone:
        /retainOnClose` keeps (?:that|its) flag when only agent-device restarts/.test(text),
    }).toEqual({
      asideFound: true,
      keptWhenAgentDeviceRestartsAlone: true,
      noUnqualifiedLossAcrossAnyRestart: true,
    });
  });
});
