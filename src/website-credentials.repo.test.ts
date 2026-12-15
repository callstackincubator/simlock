import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");

function page(path: string): string {
  return readFileSync(join(DOCS, path), "utf8");
}

function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  const end = text.indexOf("\n## ", start + 1);
  return start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
}

describe("website pages send each credential where the product reads it (#2117)", () => {
  // why: agent-device 0.22.4 parses --daemon-auth-token but its client does not record it (the flag's
  // `recorded: false`), so every later call goes out with no Authorization header (`Missing bearer
  // token`). The token reaches the proxy only through AGENT_DEVICE_DAEMON_AUTH_TOKEN.
  it("using-devices/agent-device: the handed-over lease's connect takes the secret from AGENT_DEVICE_DAEMON_AUTH_TOKEN, and no command on the page passes --daemon-auth-token", () => {
    const text = page("using-devices/agent-device.mdx");
    const handover = section(text, "Open a handed-over lease");
    const envToken = handover.search(/^export AGENT_DEVICE_DAEMON_AUTH_TOKEN=<secret>/m);
    const connect = handover.indexOf("agent-device connect proxy");

    expect({
      pageHasDaemonAuthTokenFlag: text.includes("--daemon-auth-token"),
      handoverConnects: connect !== -1,
      handoverSetsEnvTokenBeforeConnect: envToken !== -1 && envToken < connect,
    }).toEqual({
      pageHasDaemonAuthTokenFlag: false,
      handoverConnects: true,
      handoverSetsEnvTokenBeforeConnect: true,
    });
  });

  // why: over HTTP the admin secret is no credential: `authenticateRequest` asks only the
  // handover, token and proxy strategies, and the admin secret is checked at the socket `hello`
  // alone (src/auth/index.ts), so `Bearer $SIMLOCK_ADMIN_TOKEN` answers 401 `Unknown bearer token`.
  it("worker/change-a-setting: both /v1/settings curl examples, the read and the write, send a bearer variable other than $SIMLOCK_ADMIN_TOKEN", () => {
    const text = page("worker/change-a-setting.mdx");
    const bearers = (heading: string) =>
      section(text, heading)
        // why: a shell line ending in `\` goes on; joined, each curl is one line.
        .replace(/\\\n\s*/g, " ")
        .split("\n")
        .filter((line) => line.startsWith("curl ") && line.includes("/v1/settings"))
        .map((curl) => /Authorization: Bearer \$(\w+)/.exec(curl)?.[1] ?? "none");

    const read = bearers("Read every setting over HTTP");
    const write = bearers("Change settings over HTTP");

    expect({
      readCurls: read.length,
      writeCurls: write.length,
      adminSecretBearers: [...read, ...write].filter((name) => name === "SIMLOCK_ADMIN_TOKEN")
        .length,
      curlsWithNoBearerVariable: [...read, ...write].filter((name) => name === "none").length,
    }).toEqual({
      readCurls: 1,
      writeCurls: 1,
      adminSecretBearers: 0,
      curlsWithNoBearerVariable: 0,
    });
  });

  // why: the console signs in only an operator token (a 403 is refused as `not-operator`,
  // ui/src/data/sign-in-check.ts) or a proxy-signed person, whose identity is an operator; an
  // operator is admin over HTTP (src/http/dispatcher-session.ts), so `/v1/settings` never answers
  // the console 403 and the "cannot read" card never shows.
  it("reference/console: the Settings page's Daemon card no longer says it needs an admin token or shows a can't-read card, and keeps the older-daemon note", () => {
    const daemonCard =
      page("reference/console.mdx")
        .split("\n")
        .find((line) => line.startsWith("- **Daemon**:")) ?? "";

    expect({
      cardDescribed: daemonCard.length > 0,
      needsAdminToken: daemonCard.includes("needs an admin token"),
      cantReadCard: daemonCard.includes("can't read this daemon's settings"),
      olderDaemonNote: /older daemon/i.test(daemonCard),
    }).toEqual({
      cardDescribed: true,
      needsAdminToken: false,
      cantReadCard: false,
      olderDaemonNote: true,
    });
  });
});
