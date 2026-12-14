import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");

// why: the repo pins only @agent-device/proxy (package.json:79), so agent-device is not in the root
// node_modules; it resolves from the proxy's real path, where pnpm hoists it into
// node_modules/.pnpm/node_modules. The page quotes the client's wording; the installed client is the proof.
// The client's dist is split into chunks whose names change with each release, so every chunk is read.
function installedClient(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const proxy = realpathSync(join(root, "node_modules/@agent-device/proxy/package.json"));
  const dir = createRequire(proxy)
    .resolve.paths("agent-device")
    ?.map((base) => join(base, "agent-device/dist/src"))
    .find((candidate) => existsSync(candidate));
  return dir === undefined
    ? ""
    : readdirSync(dir)
        .filter((name) => name.endsWith(".js"))
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("\n");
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
  // why: agent-device 0.22.4's client refuses these itself before the call reaches Simlock
  // (its dist/src chunks): a device command before `open`, and an `open`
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

describe("a default agent-device client never sends a command to `/rpc/checked`, which Simlock does not route (#2282)", () => {
  // why: the 0.22 proxy advertises `checked-rpc` on `/health`, and Simlock serves only `/rpc`. A client uses the
  // checked route only when a remote-config profile sets `daemonRpc` (a key with no flag and no environment
  // variable) and `connect` records its target, so the default is `health`. A release that flips any of the
  // three turns this red, and then Simlock must route the checked route or stop advertising it.
  it("the installed client defaults `daemonRpc` to health, reads it only from a remote-config profile, and sends `checked` only for a target `connect` recorded", () => {
    const client = installedClient();

    expect({
      defaultsToHealth: /\w+===void 0\|\|\w+===``\)return`health`/.test(client),
      profileOnlyKey: /key:`daemonRpc`,type:`enum`,enumValues:\w+,env:!1/.test(client),
      checkedOnlyForRecordedTarget: /daemonRpc:\w+\?`checked`:void 0/.test(client),
    }).toEqual({
      defaultsToHealth: true,
      profileOnlyKey: true,
      checkedOnlyForRecordedTarget: true,
    });
  });
});
