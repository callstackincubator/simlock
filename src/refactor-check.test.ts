import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "refactor-check.mjs",
);

const TEST = [
  'import { describe, expect, it } from "vitest";',
  'import { grant } from "./index.js";',
  'describe("grant", () => {',
  '  it("grants one lease", () => {',
  "    expect(grant(1)).toBe(1);",
  "  });",
  "});",
  "",
].join("\n");

type Step = Record<string, string | null>;

const BASE: Step = {
  "src/leasing/index.ts": 'export { grant } from "./grant.js";\n',
  "src/leasing/grant.ts": "export const grant = (n: number) => n;\n",
  "src/leasing/rule.ts": "export const limit = 3;\n",
  "src/leasing/grant.test.ts": TEST,
};

// why: each case is a scratch repository: `base` holds BASE, and branch `work` makes the commits
// given, one per step; a `null` text deletes the file.
function scratch(...steps: Step[]) {
  const dir = mkdtempSync(join(tmpdir(), "refactor-check-"));
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim();
  const apply = (files: Step) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(dir, path));
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
    }
    git("add", "-A");
    git("commit", "-q", "-m", "step");
  };
  git("init", "-q", "-b", "base");
  apply(BASE);
  git("switch", "-q", "-c", "work");
  for (const step of steps) apply(step);
  return { dir, git, apply };
}

const lines = (s: string) => s.split("\n").filter((l) => l !== "");

// why: the full run prepares worktrees, lists tests, emits declarations and mutates. The script
// and its neighbours run from a copy whose worktree.sh links a node_modules holding a fake tsc
// (it copies each source file as its declaration), and a fake pnpm answers `vitest list` from
// the `it("...")` titles, `vitest run` from each pin's `// pins: <path> contains <text>` lines,
// and `mutate` with FAKE_MUTATE_OUT and FAKE_MUTATE_CODE, logging its arguments, the parent of
// the commit it runs on and the pins that commit tracks.
const SCRIPTS = ["refactor-check.mjs", "module-surface.mjs", "surface-paths.mjs", "cli-args.mjs"];
const FAKE_WORKTREE = `#!/bin/sh
dir=$(mktemp -d "\${TMPDIR:-/tmp}/wt.XXXXXX"); rmdir "$dir"
git worktree add -q --detach "$dir" "$2" >&2
cp -R "$FAKE_NODE_MODULES" "$dir/node_modules"
cygpath -m "$dir" 2>/dev/null || echo "$dir"
`;
const FAKE_TSC = String.raw`#!/usr/bin/env node
const fs = require("node:fs"); const path = require("node:path"); const { execFileSync } = require("node:child_process");
const out = process.argv[process.argv.indexOf("--outDir") + 1];
for (const f of execFileSync("git", ["ls-files", "src"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
  const to = path.join(out, f.slice(4).replace(/\.ts$/, ".d.ts"));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(f, to);
}
`;
const FAKE_PNPM = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const files = args.filter((a) => a.endsWith(".ts"));
if (args[0] === "mutate") {
  const git = (...a) => require("node:child_process").spawnSync("git", a, { encoding: "utf8" }).stdout.trim() || "none";
  const pins = git("ls-files", "*.pin.test.ts").split("\n").filter(Boolean).join(",") || "no pins";
  fs.appendFileSync(process.env.FAKE_LOG, args.join(" ") + " on " + git("rev-parse", "HEAD^") + " with " + pins + "\n");
  process.stdout.write((process.env.FAKE_MUTATE_OUT || "0 mutants on 0 changed ranges; 0 alive.") + "\n");
  process.exit(Number(process.env.FAKE_MUTATE_CODE || 0));
}
if (args[2] === "list") {
  const names = files.flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/\bit\("([^"]+)"/g)].map((m) => ({ name: m[1] })));
  fs.writeFileSync(args.find((a) => a.startsWith("--json=")).slice(7), JSON.stringify(names));
  process.exit(0);
}
const pinned = files.flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/^\/\/ pins: (\S+) contains (.+)$/gm)]);
process.exit(pinned.every(([, p, text]) => fs.existsSync(p) && fs.readFileSync(p, "utf8").includes(text)) ? 0 : 1);
`;

function fullRun(dir: string, env: Record<string, string> = {}) {
  const kit = mkdtempSync(join(tmpdir(), "refactor-kit-"));
  const scripts = join(kit, ".agents", "scripts");
  const bin = join(kit, "bin");
  const modules = join(kit, "node_modules", "typescript", "bin");
  for (const d of [scripts, bin, modules]) mkdirSync(d, { recursive: true });
  for (const f of SCRIPTS) copyFileSync(join(dirname(SCRIPT), f), join(scripts, f));
  const tool = (path: string, text: string) => {
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  tool(join(scripts, "worktree.sh"), FAKE_WORKTREE);
  tool(join(modules, "tsc"), FAKE_TSC);
  writeFakeCommand(bin, "pnpm", FAKE_PNPM);
  const log = join(kit, "pnpm.log");
  const run = spawnSync(
    process.execPath,
    [join(scripts, "refactor-check.mjs"), "--base", "base", "--head", "work"],
    {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        ...fakeCommandEnv(bin, `${dirname(process.execPath)}:/usr/bin:/bin`),
        FAKE_NODE_MODULES: join(kit, "node_modules"),
        FAKE_LOG: log,
        ...env,
      },
    },
  );
  const mutateRuns = existsSync(log) ? lines(readFileSync(log, "utf8")) : [];
  return { status: run.status, out: lines(run.stdout), err: lines(run.stderr), mutateRuns };
}

const PIN = (text: string) =>
  `// pins: src/leasing/rule.ts contains ${text}\nimport { it } from "vitest";\nit("keeps the limit", () => {});\n`;
const SPLIT: Step = {
  "src/leasing/grant.test.ts": null,
  "src/leasing/leases.test.ts": TEST,
  "src/leasing/grant.ts": null,
  "src/leasing/leases.ts": "export const grant = (n: number) => n;\n",
  "src/leasing/index.ts": 'export { grant } from "./leases.js";\n',
};
const UNPIN: Step = { "src/leasing/rule.pin.test.ts": null };

describe("refactor-check.mjs", { timeout: 60_000 }, () => {
  it("passes a split whose pins hold on both ends, mutates on the base with the pins, and prints the test counts and the mutation line", () => {
    const { dir, git } = scratch(
      { "src/leasing/rule.pin.test.ts": PIN("limit = 3") },
      SPLIT,
      UNPIN,
    );

    const result = fullRun(dir);

    expect(result.out).toEqual([
      "Tests: 1 before, 1 after.",
      "Mutation: 0 mutants on 0 changed ranges; 0 alive.",
      "refactor-check: passes",
    ]);
    expect(result.mutateRuns).toEqual([
      `mutate ${git("rev-parse", "base")} --touched-by ${git("rev-parse", "work")} on ${git("rev-parse", "base")} with src/leasing/rule.pin.test.ts`,
    ]);
    expect(result.status).toBe(0);
  });
});
