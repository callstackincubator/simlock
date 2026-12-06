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
// why: the test lint's own rule for the slow lane wants every test there to read a device.
const onDevice = (source: string) =>
  source.replaceAll("async () => {", 'async () => {\n  await simctl("boot");');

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

  it("finds every spelling of each shape", () => {
    const found = lint({
      files: {
        "src/a/sleeps.test.ts": file(
          "const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));",
          "async function settleRealTime(): Promise<void> {",
          "  await new Promise<void>((resolve) => setTimeout(resolve, 25));",
          "}",
          'it("a", async () => {',
          "  await new Promise<void>((resolve) => setTimeout(resolve, 5));",
          "  // an unrelated note",
          "  expect(a).toBe(1);",
          "  await sleep(500);",
          "  await expect(read()).resolves.toBe(1);",
          "  await pause(20);",
          "  expect(b).toBe(2);",
          "  await settleRealTime();",
          "  expect(c).toBe(3);",
          "});",
        ),
        "src/a/loops.test.ts": file(
          'it("a", async () => {',
          "  while (!done && clock.now() < 19_950) {",
          "    await flush();",
          "    vi.advanceTimersByTime(50);",
          "  }",
          "});",
        ),
        "src/a/timeouts.test.ts": file(
          'describe("a", { timeout: 20_001 }, () => {',
          '  it("b", async () => {}, 60_000);',
          '  it.each([1, 2])("c %s", { timeout: TIMEOUT }, async () => {});',
          "});",
        ),
      },
    });

    expect(found.lines).toEqual([
      `src/a/loops.test.ts:2: ${MESSAGE.loop}`,
      `src/a/sleeps.test.ts:6: ${MESSAGE.sleep}`,
      `src/a/sleeps.test.ts:9: ${MESSAGE.sleep}`,
      `src/a/sleeps.test.ts:11: ${MESSAGE.sleep}`,
      `src/a/sleeps.test.ts:13: ${MESSAGE.sleep}`,
      `src/a/timeouts.test.ts:1: ${MESSAGE.timeout}`,
      `src/a/timeouts.test.ts:2: ${MESSAGE.timeout}`,
      `src/a/timeouts.test.ts:3: ${MESSAGE.timeout}`,
    ]);
  });

  it("leaves alone the same code where it is right, outside the files a rule reads, and in the timing lanes", () => {
    const right = file(
      "const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));",
      "async function until(seen: () => boolean): Promise<void> {",
      "  while (!seen()) await new Promise((resolve) => setTimeout(resolve, 10));",
      "}",
      "async function untilRead(): Promise<void> {",
      "  await new Promise((resolve) => setTimeout(resolve, 10));",
      "  if (!read()) await untilRead();",
      "}",
      'it("waits for the event, a turn or a poll", { timeout: 20_000 }, async () => {',
      "  await new Promise((resolve) => setTimeout(resolve, 50));",
      "  await expect.poll(() => received).toBe(true);",
      "  await new Promise((resolve) => setTimeout(resolve, 50));",
      "  await vi.waitFor(() => expect(received).toBe(true));",
      "  await new Promise((resolve) => setTimeout(resolve, 0));",
      "  expect(a).toBe(1);",
      "  await settle();",
      "  expect(b).toBe(2);",
      "  await until(() => c === 3);",
      "  expect(c).toBe(3);",
      "  await untilRead();",
      "  expect(d).toBe(4);",
      "  for (let beat = 0; beat < 3; beat += 1) {",
      "    clock.advance(1_000);",
      "    await flush();",
      "  }",
      "  for (let tick = 0; tick < 25 && !settled; tick += 1) await flush();",
      "  await expect.poll(() => done, { timeout: 60_000 }).toBe(true);",
      "}, 5_000);",
    );

    expect(
      lint({
        files: {
          "src/a/right.test.ts": right,
          "src/a/product.ts": SLEEP + PORT + LOOP + TIMEOUT,
          "src/a/x.timing.test.ts": SLEEP + LOOP + TIMEOUT,
          "src/a/x.pin.test.ts": SLEEP + PORT + LOOP + TIMEOUT,
          "e2e/slow-x.test.ts": onDevice(SLEEP + LOOP + TIMEOUT),
          "e2e/x.test.ts": TIMEOUT,
        },
      }),
    ).toEqual({ status: 0, lines: [] });
    expect(
      lint({ files: { "e2e/slow-x.test.ts": onDevice(PORT), "src/a/x.timing.test.ts": PORT } })
        .lines,
    ).toEqual([
      `e2e/slow-x.test.ts:3: ${MESSAGE.port}`,
      `src/a/x.timing.test.ts:2: ${MESSAGE.port}`,
    ]);
  });

  it("a comment with why: directly above a finding excuses it, and no comment further away does", () => {
    const excused = file(
      'it("a", async () => {',
      "  // why: the port must be closed, the test dials a dead one",
      "  const deadPort = await freeLoopbackPort();",
      "  /**",
      "   * why: the producer is paced on the real clock, one frame every 20 ms,",
      "   * and nothing announces a frame.",
      "   */",
      "  await new Promise((resolve) => setTimeout(resolve, 20));",
      "  expect(frames).toBe(1);",
      "  // why: every step's work is a resolved promise, which one turn drains",
      "  // on any machine.",
      "  for (let tick = 0; tick < 25 && !settled; tick += 1) {",
      "    clock.advance(1_000);",
      "    await flush();",
      "  }",
      "});",
      "// why: copies 2 GiB through a real pipe",
      'it("b", { timeout: 120_000 }, async () => {});',
    );
    const not = file(
      "// why: this suite talks to a real server",
      'describe("a", () => {',
      '  it("b", async () => {',
      "    // why: a note about the next line only",
      "    prepare();",
      "    const port = await freeLoopbackPort();",
      "    // the port must be closed",
      "    const other = await freeLoopbackPort();",
      "    // why: separated from the call by a blank line",
      "",
      "    const far = await freeLoopbackPort();",
      "  });",
      "});",
    );

    expect(lint({ files: { "src/a/excused.test.ts": excused } })).toEqual({
      status: 0,
      lines: [],
    });
    expect(lint({ files: { "src/a/not.test.ts": not } }).lines).toEqual([
      `src/a/not.test.ts:6: ${MESSAGE.port}`,
      `src/a/not.test.ts:8: ${MESSAGE.port}`,
      `src/a/not.test.ts:11: ${MESSAGE.port}`,
    ]);
  });

  it("a known finding passes, one more in its file fails with every finding of the file, and one fewer must leave the list", () => {
    const two = file(
      'it("a", async () => {',
      "  const first = await freeLoopbackPort();",
      "  const second = await freeLoopbackPort();",
      "});",
    );
    const files = { "src/a/x.test.ts": two, "src/a/y.test.ts": SLEEP };
    const known = (ports: number) => ({
      "port-picked-then-bound": { "src/a/x.test.ts": ports },
      "sleep-then-assert": { "src/a/y.test.ts": 1 },
    });

    expect(lint({ files, known: known(2) })).toEqual({ status: 0, lines: [] });
    expect(lint({ files, known: known(1) }).lines).toEqual([
      `src/a/x.test.ts:2: ${MESSAGE.port}`,
      `src/a/x.test.ts:3: ${MESSAGE.port}`,
      `src/a/x.test.ts: 2 findings of port-picked-then-bound above, 1 of them known (${KNOWN}): one is new`,
    ]);
    expect(lint({ files, known: known(3) }).lines).toEqual([
      `${KNOWN}: src/a/x.test.ts has 2 of port-picked-then-bound now, not 3: lower its count, the list only shrinks`,
    ]);
    expect(lint({ files: { "src/a/x.test.ts": two }, known: known(2) }).lines).toEqual([
      `${KNOWN}: src/a/y.test.ts has 0 of sleep-then-assert now, not 1: remove its entry, the list only shrinks`,
    ]);
  });

  it("the list may move a finding to another file but not hold more of a rule than it did at the base", () => {
    const files = { "src/a/moved.test.ts": PORT, "src/a/y.test.ts": PORT };
    const atBase = { "port-picked-then-bound": { "src/a/x.test.ts": 1 } };

    expect(
      lint({
        files: { "src/a/moved.test.ts": PORT },
        knownAtBase: atBase,
        known: { "port-picked-then-bound": { "src/a/moved.test.ts": 1 } },
      }),
    ).toEqual({ status: 0, lines: [] });
    expect(
      lint({
        files,
        knownAtBase: atBase,
        known: { "port-picked-then-bound": { "src/a/moved.test.ts": 1, "src/a/y.test.ts": 1 } },
      }).lines,
    ).toEqual([
      `${KNOWN}: port-picked-then-bound lists 2 findings, 1 at base: the list only shrinks; fix the new finding, or say why it is right in a "why:" comment above it`,
    ]);
  });

  it("given files, reads only those, unless one of them is a rule or the list", () => {
    const files = { "src/a/x.test.ts": PORT, "src/a/y.test.ts": SLEEP };
    const stale = { "sleep-then-assert": { "src/a/gone.test.ts": 1 } };

    expect(lint({ files }, "src/a/x.test.ts").lines).toEqual([
      `src/a/x.test.ts:2: ${MESSAGE.port}`,
    ]);
    expect(lint({ files, known: stale }, "src/a/x.test.ts", "src/a/deleted.test.ts").lines).toEqual(
      [`src/a/x.test.ts:2: ${MESSAGE.port}`],
    );
    expect(
      lint({ files }, "src/a/x.test.ts", ".agents/test-shapes/sleep-then-assert.yml").lines,
    ).toEqual([`src/a/x.test.ts:2: ${MESSAGE.port}`, `src/a/y.test.ts:3: ${MESSAGE.sleep}`]);
    expect(lint({ files, known: {} }, "src/a/x.test.ts", KNOWN).lines).toEqual([
      `src/a/x.test.ts:2: ${MESSAGE.port}`,
      `src/a/y.test.ts:3: ${MESSAGE.sleep}`,
    ]);
    expect(lint({ files: { "src/a/x.ts": PORT } }, "src/a/x.ts")).toEqual({
      status: 0,
      lines: [],
    });
  });

  it("exits 2 with the reason on stderr and prints no finding when ast-grep cannot read a rule, or is not installed", () => {
    const files = { "src/a/x.test.ts": PORT };
    const broken = file("id: broken", "language: TypeScript", "rule:", "  kind: no_such_kind");

    const unread = run({ files: { ...files, ".agents/test-shapes/broken.yml": broken } }, []);
    expect({ status: unread.status, lines: unread.lines }).toEqual({ status: 2, lines: [] });
    expect(unread.stderr).toMatch(/^test-shapes: ast-grep failed, so no shape was checked: /m);
    expect(unread.stderr).toContain("Kind `no_such_kind` is invalid");

    // why: a copy of the scripts outside the repo finds no node_modules above it, which is a
    // checkout nobody ran `pnpm install` in.
    const scripts = join(scratch, "not-installed", ".agents", "scripts");
    cpSync(join(REPO, ".agents", "scripts"), scripts, { recursive: true });
    const absent = run({ files }, [], join(scripts, "test-lint.mjs"));
    expect({ status: absent.status, lines: absent.lines }).toEqual({ status: 2, lines: [] });
    expect(absent.stderr).toMatch(
      /^test-shapes: ast-grep failed, so no shape was checked: Cannot find module '@ast-grep\/cli\/postinstall\.js': run pnpm install$/m,
    );
  });
});
