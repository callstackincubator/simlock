import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "docs-surface-check.mjs",
);

const BASE: Record<string, string> = {
  "src/cli/tree.ts": 'export const tree = { lease: "lease" };\n',
  "src/core/config/config.ts": "export const defaults = { ttl: 1 };\n",
  "src/contract/errors/errors.ts":
    "export const helper = 1;\nexport const ERROR_TABLE: Table = {\n  BAD_REQUEST: { exit: 2 },\n};\n",
  "src/mcp/server.ts":
    'server.registerTool(\n  "list_devices",\n  { title: "List devices" },\n  async () => {\n    return run();\n  },\n);\n',
  "src/mcp/contracts.ts": "export const schema = z.object({});\n",
  "src/http/route-declarations.ts":
    'const internal = 1;\nexport const healthz = declareRoute({ method: "get", path: "/v1/healthz" });\n',
  "src/client/index.ts": "export { connect } from './x.js';\n",
  "src/admin/index.ts": "export { admin } from './y.js';\n",
  "packages/e2e/src/index.ts":
    "export function simlockDevices(options: Options) {\n  return createProvider(options);\n}\n",
  "src/bus/index.ts":
    'export interface EventMap {\n  "lease.granted": { readonly id: string };\n}\nexport const bus = 1;\n',
  "website/src/content/docs/docs/reference/cli.mdx": "# CLI\n",
};

function repo(after: Record<string, string>, message = "head"): string {
  const dir = mkdtempSync(join(tmpdir(), "docs-surface-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  git("init", "-q", "-b", "base");
  write(BASE);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "work");
  write(after);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", message);
  return dir;
}

function check(dir: string) {
  try {
    execFileSync("node", [SCRIPT, "--base", "base"], { cwd: dir, encoding: "utf8" });
    return { status: 0, stdout: "" };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, stdout: failed.stdout };
  }
}

const edit = (file: string, from: string, to: string) => ({
  [file]: BASE[file]!.replace(from, to),
});

// why: each case builds a git repository from several git commands, and a Windows runner starts a
// process in about half a second, so a case there takes 4 s idle and more than 20 s under load.
describe("docs-surface-check.mjs", { timeout: 90_000 }, () => {
  it("requires a website update for a changed CLI command", () => {
    const change = edit("src/cli/tree.ts", '"lease" }', '"lease", nuke: "nuke" }');
    expect(check(repo(change))).toEqual({
      status: 1,
      stdout: expect.stringContaining("The public surface changed (cli)"),
    });
    const page = "website/src/content/docs/docs/reference/cli.mdx";
    expect(check(repo({ ...change, [page]: "# CLI\n\nUse nuke.\n" }))).toEqual({
      status: 0,
      stdout: "",
    });
  });
});
