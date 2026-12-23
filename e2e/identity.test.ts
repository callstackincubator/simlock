import { execFile } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { waitFor, withHttpDaemon, type TestEnv } from "./helpers/index.js";
import { REPO_ROOT } from "./helpers/repo-root.js";

interface HttpDaemon {
  readonly env: TestEnv;
  readonly baseUrl: string;
}

async function httpDaemon(mode: "worker" | "gateway"): Promise<HttpDaemon> {
  const { env, port } = await withHttpDaemon((port) => {
    const http = { enabled: true, host: "127.0.0.1", port };
    return mode === "gateway"
      ? { agentId: "claude-1", configOverrides: { http }, driver: "none", role: "gateway" as const }
      : { agentId: "claude-1", configOverrides: { http } };
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(
    async () => {
      try {
        return (await fetch(`${baseUrl}/v1/healthz`)).ok;
      } catch {
        return false;
      }
    },
    { label: "HTTP listener accepting connections" },
  );
  return { baseUrl, env };
}

describe("identity.get", () => {
  it("simlock whoami prints the four labelled lines for the CLI's own session, and --json prints the same as one object, on a worker and on a gateway", async () => {
    for (const mode of ["worker", "gateway"] as const) {
      const { env } = await httpDaemon(mode);

      const text = await env.cli(["whoami"]);
      expect(text.code, `${mode}: ${text.stderr}`).toBe(0);
      expect(text.stdout.trimEnd().split("\n"), mode).toEqual([
        "Principal: claude-1",
        "Name:      claude-1",
        "Role:      admin",
        "Via:       socket",
      ]);

      const json = await env.cli(["whoami", "--json"]);
      expect(json.code, `${mode}: ${json.stderr}`).toBe(0);
      expect(json.json, mode).toEqual({
        name: "claude-1",
        principal: "claude-1",
        role: "admin",
        via: "socket",
      });
    }
  });

  it("a token from --token-file, a pipe of the shell's or --token - opens the session it stands for, on the socket and through --url, and a refused one says so without it", async () => {
    const { baseUrl, env } = await httpDaemon("worker");
    const minted = await env.cli(["token", "create", "--role", "operator", "--label", "console"]);
    expect(minted.code, minted.stderr).toBe(0);
    const { secret } = minted.json as { secret: string };
    const file = join(env.home, "operator.token");
    await writeFile(file, `${secret}\n`, { mode: 0o600 });

    for (const target of [[], ["--url", baseUrl]]) {
      for (const [form, input] of [
        [["--token-file", file], undefined],
        [["--token", "-"], `${secret}\nmore`],
        [["--token", secret], undefined],
      ] as const) {
        const answered = await env.cli(
          ["whoami", "--json", ...target, ...form],
          input === undefined ? {} : { input },
        );
        expect(answered.code, answered.stderr).toBe(0);
        expect(answered.stderr).toBe("");
        expect(answered.json).toMatchObject({
          role: "admin",
          ...(target.length === 0 ? {} : { name: "console", via: "token" }),
        });
      }
    }

    const wrong = await env.cli(["whoami", "--url", baseUrl, "--token-file", secret]);
    expect(wrong.code).toBe(2);
    expect(wrong.error?.code).toBe("USAGE");
    expect(wrong.stderr).not.toContain(secret);

    if (process.platform === "win32") return;
    await chmod(file, 0o644);
    const open = await env.cli(["whoami", "--json", "--url", baseUrl, "--token-file", file]);
    expect(open.json).toMatchObject({ name: "console" });
    expect(open.stderr).toContain("chmod 600");

    const { stdout, stderr } = await promisify(execFile)("bash", [
      "-c",
      '"$0" "$1" whoami --json --url "$2" --token-file <(cat "$3")',
      process.execPath,
      join(REPO_ROOT, "dist/cli/main.js"),
      baseUrl,
      file,
    ]);
    expect(JSON.parse(stdout)).toMatchObject({ name: "console", role: "admin" });
    expect(stderr).toBe("");
  });
});
