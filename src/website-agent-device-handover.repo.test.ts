import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");

// why: the repo pins only @agent-device/proxy (package.json:79), so agent-device is not in the root
// node_modules; it resolves from the proxy's real path, where pnpm hoists it into
// node_modules/.pnpm/node_modules. The page quotes the client's wording; the installed client is the proof.
function installedClient(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const proxy = realpathSync(join(root, "node_modules/@agent-device/proxy/package.json"));
  const file = createRequire(proxy)
    .resolve.paths("agent-device")
    ?.map((dir) => join(dir, "agent-device/dist/src/connection-lease-transaction.js"))
    .find((candidate) => existsSync(candidate));
  return file === undefined ? "" : readFileSync(file, "utf8");
}

const BEFORE_OPEN = "No active proxy device lease for this session; run open first";
const PLATFORM =
  "Active remote connection is already bound to a different platform. Re-run connect --force to replace it";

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
  // (dist/src/connection-lease-transaction.js): a device command before `open`, and an `open`
  // for another platform than the one the connection is already bound to. The test also finds
  // both strings in the installed client, so a reworded refusal turns the page stale and red.
  it("the before-open bullet quotes the client's 'run open first' refusal and the already-chosen bullet quotes its 'bound to a different platform' refusal", () => {
    const client = installedClient();
    const handover = section(
      readFileSync(join(DOCS, "using-devices/agent-device.mdx"), "utf8"),
      "Open a handed-over lease",
    );
    const beforeOpen = bullet(handover, "Before `open`");
    const alreadyChosen = bullet(handover, "The device is already chosen");

    expect({
      clientSaysBeforeOpen: client.includes(BEFORE_OPEN),
      clientSaysPlatform: client.includes(PLATFORM),
      beforeOpenBulletFound: beforeOpen !== "",
      alreadyChosenBulletFound: alreadyChosen !== "",
      beforeOpenQuotesClient: beforeOpen.includes(BEFORE_OPEN),
      alreadyChosenQuotesClient: alreadyChosen.includes(PLATFORM),
    }).toEqual({
      clientSaysBeforeOpen: true,
      clientSaysPlatform: true,
      beforeOpenBulletFound: true,
      alreadyChosenBulletFound: true,
      beforeOpenQuotesClient: true,
      alreadyChosenQuotesClient: true,
    });
  });
});
