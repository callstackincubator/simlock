import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");

function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  const end = text.indexOf("\n## ", start + 1);
  return start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
}

function bullet(text: string, start: string): string {
  return text.split("\n").find((line) => line.startsWith(`- **${start}`)) ?? "";
}

describe("the handed-over lease section quotes what agent-device's client shows (#2130)", () => {
  // why: agent-device 0.21.43's client refuses these itself before the call reaches Simlock
  // (dist/src/connection-lease-transaction.js): any command but open/install before `open`, and
  // an `open` for another platform than the one the connection is already bound to.
  it("the before-open bullet quotes the client's 'run open first' refusal and the already-chosen bullet quotes its 'bound to a different platform' refusal", () => {
    const handover = section(
      readFileSync(join(DOCS, "using-devices/agent-device.mdx"), "utf8"),
      "Open a handed-over lease",
    );
    const beforeOpen = bullet(handover, "Before `open`");
    const alreadyChosen = bullet(handover, "The device is already chosen");

    expect({
      beforeOpenBulletFound: beforeOpen !== "",
      alreadyChosenBulletFound: alreadyChosen !== "",
      beforeOpenQuotesClient: beforeOpen.includes(
        "No active proxy device lease for this session; run open first",
      ),
      alreadyChosenQuotesClient: alreadyChosen.includes(
        "Active remote connection is already bound to a different platform. Re-run connect --force to replace it",
      ),
    }).toEqual({
      beforeOpenBulletFound: true,
      alreadyChosenBulletFound: true,
      beforeOpenQuotesClient: true,
      alreadyChosenQuotesClient: true,
    });
  });
});
