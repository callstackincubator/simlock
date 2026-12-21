import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, ".agents", "scripts", "test-lint.mjs");
const KNOWN = ".agents/test-shapes/known.json";
const scratch = mkdtempSync(join(tmpdir(), "test-shapes-"));
let counter = 0;

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const MESSAGE = {
  sleep:
    'a sleep before an assertion passes only while the machine is faster than the sleep: wait for the event itself (await once(emitter, "name"), await vi.waitFor(() => expect(...))), or say why real time must pass in a "why:" comment above the sleep (testing 5)',
  port: 'a port picked now and bound later can be taken in between: start on it with startOnFreePort(start) or withHttpDaemon(...), which bind and retry, or say why the port must be free and unbound in a "why:" comment above (testing 5)',
  loop: 'a loop that gives each step of a fake clock a fixed number of turns runs out of fake time when the machine is busy: use advanceUntil(clock, promise, { withinMs, stepMs }) from src/test-support/advance-until.ts, which waits for the work each step started, or say why the turns are enough in a "why:" comment above the loop (testing 5)',
  timeout:
    'a test that needs more than its lane\'s 20 s says why in a "why:" comment above it, or is made faster: a raised timeout with no reason hides the next slowdown (testing 5)',
};

const file = (...lines: string[]) => `${lines.join("\n")}\n`;

interface Tree {
  readonly files: Record<string, string>;
  /** why: the list at the base commit, when it differs from the one the run reads. */
  readonly knownAtBase?: unknown;
  readonly known?: unknown;
  readonly withoutRule?: string;
}

interface Run {
  readonly status: number | null;
  readonly lines: string[];
  readonly stderr: string;
}

// why: a checkout laid out like the repo, with a copy of the repo's rules, one commit on `base`
// and the files under test uncommitted, which is what the commit hook and CI both read.
function run(tree: Tree, args: readonly string[], script = SCRIPT): Run {
  const dir = join(scratch, String(counter++));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const git = (...words: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...words], { cwd: dir });
  mkdirSync(dir);
  cpSync(join(REPO, ".agents", "test-shapes"), join(dir, ".agents", "test-shapes"), {
    recursive: true,
  });
  rmSync(join(dir, KNOWN));
  if (tree.withoutRule !== undefined) {
    rmSync(join(dir, ".agents", "test-shapes", `${tree.withoutRule}.yml`));
  }
  if (tree.knownAtBase !== undefined) write(KNOWN, JSON.stringify(tree.knownAtBase));
  git("init", "-q", "-b", "base");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  if (tree.known !== undefined) write(KNOWN, JSON.stringify(tree.known));
  for (const [path, text] of Object.entries(tree.files)) write(path, text);
  const done = spawnSync(process.execPath, [script, "--base", "base", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  return {
    status: done.status,
    lines: done.stdout.split("\n").filter((line) => line !== ""),
    stderr: done.stderr,
  };
}

// why: exit 1 with its findings printed is a finding. Any other failure is a lint that did not
// run: its reason is on stderr, and without it the assertion that follows shows only a list with
// nothing in it.
function lint(tree: Tree, ...args: string[]): { status: number; lines: string[] } {
  const { status, lines, stderr } = run(tree, args);
  if (status !== 0 && (status !== 1 || lines.length === 0)) {
    throw new Error(`test-lint.mjs exited ${status} without linting: ${stderr}`);
  }
  return { status, lines };
}

const SLEEP = file(
  'it("answers", async () => {',
  "  send();",
  "  await new Promise((resolve) => setTimeout(resolve, 50));",
  "  expect(received).toBe(true);",
  "});",
);
const PORT = file(
  'it("serves", async () => {',
  "  const port = await freeLoopbackPort();",
  "  await startDaemon({ port });",
  "});",
);
const LOOP = file(
  'it("settles", async () => {',
  "  for (let tick = 0; tick < 25 && !settled; tick += 1) {",
  "    clock.advance(1_000);",
  "    await settle();",
  "  }",
  "  expect(settled).toBe(true);",
  "});",
);
const TIMEOUT = file('it("copies", { timeout: 120_000 }, async () => {', "  await copy();", "});");

// why: each case builds a git checkout and starts node and ast-grep, a third of a second on an idle
// machine and several times that under a full parallel run.
describe("the test shapes of testing rule 5 (.agents/test-shapes)", { timeout: 60_000 }, () => {
  it("each rule finds its shape in a test file and in a test helper, and nothing once the rule's file is gone", () => {
    const cases = [
      { rule: "sleep-then-assert", source: SLEEP, line: 3, message: MESSAGE.sleep },
      { rule: "port-picked-then-bound", source: PORT, line: 2, message: MESSAGE.port },
      { rule: "fixed-turns-clock-loop", source: LOOP, line: 2, message: MESSAGE.loop },
    ];
    for (const { rule, source, line, message } of cases) {
      const files = {
        "src/a/x.test.ts": source,
        "src/a/test-rig.ts": source,
        "src/a/testing.ts": source,
        "src/test-support/wait.ts": source,
        "e2e/helpers/daemon.ts": source,
        "ui/src/page.dom.test.tsx": `const page = <main />;\n${source}`,
      };
      const found = lint({ files });
      expect(found.lines, rule).toEqual([
        `e2e/helpers/daemon.ts:${line}: ${message}`,
        `src/a/test-rig.ts:${line}: ${message}`,
        `src/a/testing.ts:${line}: ${message}`,
        `src/a/x.test.ts:${line}: ${message}`,
        `src/test-support/wait.ts:${line}: ${message}`,
        `ui/src/page.dom.test.tsx:${line + 1}: ${message}`,
      ]);
      expect(found.status, rule).toBe(1);
      expect(lint({ files, withoutRule: rule }), rule).toEqual({ status: 0, lines: [] });
    }

    const files = { "src/a/x.test.ts": TIMEOUT, "ui/src/x.test.tsx": TIMEOUT };
    expect(lint({ files })).toEqual({
      status: 1,
      lines: [`src/a/x.test.ts:1: ${MESSAGE.timeout}`, `ui/src/x.test.tsx:1: ${MESSAGE.timeout}`],
    });
    expect(lint({ files, withoutRule: "unexplained-timeout" })).toEqual({ status: 0, lines: [] });
  });
});
