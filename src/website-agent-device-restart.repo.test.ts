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

// why: the front's map entry stores retainOnClose at allocate and a re-allocate from a surviving
// entry carries it; an entry rebuilt from leasing has none (ADR 0071 §1 and Consequences). So the
// flag survives agent-device restarting alone (edge-restart.test.ts), a gateway restarting alone, and
// a worker restarting behind a gateway that kept its entry (gateway-front-restart.test.ts); it is lost
// when a standalone worker restarts, or a gateway and then its worker, and the next close ends the lease.
describe("the agent-device page's restart aside on retainOnClose (#2614)", () => {
  it("says a retainOnClose lease keeps the flag when agent-device restarts alone, when only the gateway restarts and when only the worker behind it restarts, and loses it, so that close ends the lease, when a standalone worker restarts or a gateway and then its worker", () => {
    const text = aside(readFileSync(PAGE, "utf8"));
    const sentences = text
      .replace(/\s+/g, " ")
      .split(/(?<=\.) /)
      .filter((sentence) => /\bflag\b/.test(sentence));
    const keeps = sentences.find((sentence) => /\bkeeps\b/.test(sentence)) ?? "";
    const loses = sentences.find((sentence) => /\bloses\b/.test(sentence)) ?? "";

    expect({
      asideFound: text !== "",
      noUnqualifiedLossAcrossAnyRestart: !text.includes("loses that flag across a restart."),
      keptWhenAgentDeviceRestartsAlone: /\bagent-device restarts alone\b/.test(keeps),
      keptWhenOnlyTheGatewayRestarts: /\bonly the gateway\b/.test(keeps),
      keptWhenOnlyTheWorkerBehindAGatewayRestarts: /\bonly (?:its|the) worker\b/.test(keeps),
      lostWhenAStandaloneWorkerRestarts: /\bstandalone worker restarts\b/.test(loses),
      lostWhenAGatewayAndThenItsWorkerRestart: /\ba gateway and then (?:its|the) worker\b/.test(
        loses,
      ),
      closeThenEndsTheLease: /`close` ends the lease/.test(loses),
    }).toEqual({
      asideFound: true,
      noUnqualifiedLossAcrossAnyRestart: true,
      keptWhenAgentDeviceRestartsAlone: true,
      keptWhenOnlyTheGatewayRestarts: true,
      keptWhenOnlyTheWorkerBehindAGatewayRestarts: true,
      lostWhenAStandaloneWorkerRestarts: true,
      lostWhenAGatewayAndThenItsWorkerRestart: true,
      closeThenEndsTheLease: true,
    });
  });
});
