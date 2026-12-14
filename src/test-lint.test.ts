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
  "test-lint.mjs",
);

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function repo(before: Record<string, string>, after: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "test-lint-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
  git("init", "-q", "-b", "base");
  write(dir, { "README.md": "# Base\n", ...before });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "work");
  write(dir, after);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "head");
  return dir;
}

function lint(dir: string, ...args: string[]) {
  return run(dir, "--base", "base", "--head", "HEAD", ...args);
}

function run(dir: string, ...args: string[]) {
  try {
    const stdout = execFileSync("node", [SCRIPT, ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

const file = (...lines: string[]) => `${lines.join("\n")}\n`;

const TIME =
  "a bound on real time goes in a *.timing.test.ts file or the slow lane; here drive a fake clock and assert the exact value (testing 5)";
const BUDGET =
  "bound real time in the slow lane with withinBudget(name, measuredMs, budgetMs) from e2e/helpers, which grows the bound with host load and logs the value (testing 5)";
const SKIP =
  "never skip, focus or defer a test to get to green; fix it or delete it, and gate a live-device test on a SIMLOCK_ variable (testing 5)";
const DEVICE =
  'a slow test reads a real device (simctl, adb, a snapshot, a stream); move this one to the fast lane or a unit test, or say why it needs the real stack in a "why:" comment above it (testing 7)';
const VACUOUS =
  "this assertion also passes on a failure; assert the exact value, or the named error and its code (testing 10)";
const INTERNAL =
  'a test of an internal file says which reason holds in a "why:" comment above its first describe (pure logic with many cases, an ordering the surface cannot force, or a part of a decomposed module), or tests through index.ts (testing 6)';
const BOUND =
  'bound this wire input with .max(), .length() or .regex(), or say why it needs none in a "why:" comment right above (always-in-scope 8)';

const FAKE =
  "on Windows a fake command is a copy of node.exe: build it with writeFakeCommand(dir, name, source) and run the script with fakeCommandEnv(dir), both; a fake the script calls with an option first (pmset -g) never runs there, so keep that case off win32 with process.platform or give the script its input another way (Windows CI)";
const CRLF =
  "Git for Windows checks this repository out with CRLF, so a line the script quotes from a checked-out file ends in \\r there: set core.autocrlf true on the checkout here so this host sees it too, and trim the line in the script (Windows CI)";
const IDENTITY =
  "Windows CI's git has no identity, and a commit or merge refuses without one: give this git call -c user.name=t -c user.email=t@t (Windows CI)";
const SCRIPT_LINE = 'const SCRIPT = join(ROOT, ".agents", "scripts", "metrics.mjs");';

const LEASING_INDEX = { "src/leasing/index.ts": "export const leasing = 1;\n" };

describe("test-lint.mjs", () => {
  it.each([
    {
      rule: "testing 5, a real-time bound",
      before: {},
      failing: {
        "src/a/health.test.ts": file(
          "it('answers in time', () => {",
          "  const started = Date.now();",
          "  expect(Date.now() - started).toBeLessThan(2_000);",
          "});",
          "it('answers fast', () => {",
          "  const elapsed = performance.now();",
          "  expect(elapsed).toBeGreaterThan(0);",
          "});",
        ),
      },
      expected: [`src/a/health.test.ts:3: ${TIME}`, `src/a/health.test.ts:7: ${TIME}`],
      passing: {
        "src/a/health.timing.test.ts": file(
          "const started = Date.now();",
          "expect(Date.now() - started).toBeLessThan(2_000);",
        ),
        "src/a/clock.test.ts": file(
          "const at = Date.now();",
          "clock.advance(2_000);",
          "expect(clock.now()).toBe(3_000);",
          "expect(connection.serverNow() - Date.now()).toBe(90_000);",
        ),
      },
    },
    {
      rule: "testing 5, a real-time bound from above in a slow-lane file",
      before: {},
      failing: {
        "e2e/slow-ios.test.ts": file(
          "it('streams', async () => {",
          "  expect(Date.now() - started).toBeLessThan(limit);",
          "  expect(",
          "    Math.max(...gaps),",
          "    'went over 5.5 s without a key frame',",
          "  ).toBeLessThanOrEqual(5_500);",
          "  expect(switched, 'the switch took too long').toBeLessThan(SWITCH_BOUND_MS);",
          "  const elapsed = Date.now() - asked;",
          "  expect(",
          "    elapsed,",
          "    'the refusal took too long',",
          "  ).toBeLessThan(limit);",
          "  expect(expired.timestamp).toBeLessThanOrEqual(",
          "    Math.max(lastRenewal + 20_000, answeredAt) + 5_000,",
          "  );",
          "  await stream(device);",
          "});",
        ),
      },
      expected: [2, 6, 7, 12, 13].map((n) => `e2e/slow-ios.test.ts:${n}: ${BUDGET}`),
      passing: {
        "e2e/slow-android.test.ts": file(
          "it('streams', async () => {",
          "  withinBudget('key frame gap', Math.max(...gaps), 5_500);",
          "  withinBudget('refusal', Date.now() - asked, 10_000);",
          "  expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(720);",
          "  expect(exitedAt - startedAt).toBeGreaterThanOrEqual(20_000);",
          "  expect(held.length, 'sent nothing for 35_000 ms').toBeLessThan(count);",
          "  expect(seconds / 60).toBeLessThan(0.3);",
          "  await stream(device);",
          "});",
        ),
        "e2e/lease.test.ts": file("expect(sizeBytes).toBeLessThan(5_000);"),
      },
    },
    {
      rule: "testing 7, a slow-lane test that reads no device",
      before: {},
      failing: {
        "e2e/slow-ios.test.ts": file(
          "it('a stream in the title is no read', async () => {",
          "  // nor is simctl in a comment",
          "  expect(await env.cli(['status'])).toMatchObject({ code: 0 });",
          "});",
          "it.each([1, 2])('queues %i', { timeout: 1 }, async () => {",
          "  expect(grants).toEqual([]);",
          "});",
        ),
      },
      expected: [1, 5].map((n) => `e2e/slow-ios.test.ts:${n}: ${DEVICE}`),
      passing: {
        "e2e/slow-ios.test.ts": file(
          "it('boots', async () => {",
          "  await run('xcrun', ['simctl', 'bootstatus', udid]);",
          "});",
          "it.runIf(ios)('frames', async () => {",
          "  expect(await streamOf(lease)).toHaveLength(3);",
          "});",
          "async function leaseAdb(",
          "  serial: string,",
          "): Promise<string> {",
          "  const ignored = serial;",
          "  return run('adb', ['devices']);",
          "}",
          "it('reads through a helper with a wrapped signature', async () => {",
          "  expect(await leaseAdb('x')).toBe('x');",
          "});",
          "async function serialOf({",
          "  name,",
          "}: { name: string }): Promise<string> {",
          "  return run('adb', ['-s', name, 'get-serialno']);",
          "}",
          "const serialAgain = async ({",
          "  name,",
          "}: { name: string }): Promise<string> => {",
          "  return serialOf({ name });",
          "};",
          "it('reads through helpers with a wrapped destructured signature', async () => {",
          "  expect(await serialAgain({ name: 'x' })).toBe('x');",
          "});",
          "async function udids() {",
          "  return run('xcrun', ['simctl', 'list']);",
          "}",
          "const booted = async () => (await udids()).filter(Boolean);",
          "it('reads through a helper', async () => {",
          "  expect(await booted()).toHaveLength(1);",
          "});",
          "it('leases on a real driver', async () => {",
          "  await withDaemon({ driver: 'real' });",
          "});",
          "// why: proves the real launchd service, which reads no device",
          "it('installs the service', async () => {",
          "  expect(installed).toBe(true);",
          "});",
        ),
        "e2e/lease.test.ts": file("it('queues', async () => {});"),
      },
    },
    {
      rule: "testing 5, a skipped or focused test",
      before: {},
      failing: {
        "src/a/grant.test.ts": file(
          "it.skip('grants a lease', () => {});",
          "describe.only('the queue', () => {});",
          "it.skipIf(slow)('reclaims', () => {});",
          "it.todo('releases');",
        ),
      },
      expected: [1, 2, 3, 4].map((n) => `src/a/grant.test.ts:${n}: ${SKIP}`),
      passing: {
        "src/a/live.test.ts": file(
          "const live = process.env.SIMLOCK_LIVE_ANDROID === '1' ? it : it.skip;",
          "it.skipIf(process.platform !== 'darwin')('builds on a Mac', () => {});",
        ),
        "e2e/slow-android.test.ts": file(
          "describe.skipIf(!hasAndroidSdk)('on an emulator', () => {});",
        ),
        "src/a/grant.pin.test.ts": file('it.skip("records a grant", () => {});'),
      },
    },
    {
      rule: "testing 10, an assertion a failure satisfies",
      before: {},
      failing: {
        "src/a/fail.test.ts": file(
          "expect(failure).toBeInstanceOf(Error);",
          "expect(state).not.toBe('pending');",
          "expect(recorded[0]?.()).toBe(1);",
        ),
      },
      expected: [1, 2, 3].map((n) => `src/a/fail.test.ts:${n}: ${VACUOUS}`),
      passing: {
        "src/a/fail.test.ts": file(
          "expect(failure).toMatchObject({ code: 'PROVISION_FAILED' });",
          "const answer = handlers.get('x')?.(1);",
          "expect(answer).toBe(2);",
          "await expect(",
          "  run({ onOutput: (chunk) => sink?.(chunk) }),",
          ").resolves.toBe(0);",
        ),
      },
    },
    {
      rule: "testing 6, a test of an internal file",
      before: LEASING_INDEX,
      failing: {
        "src/leasing/wait-queue.test.ts": file(
          "import { describe, it } from 'vitest';",
          "",
          "import { plan } from './wait-queue.js';",
          "",
          "describe('the wait queue', () => {",
          "  it('plans', () => plan());",
          "});",
        ),
      },
      expected: [`src/leasing/wait-queue.test.ts:3: ${INTERNAL}`],
      passing: {
        "src/leasing/planner.test.ts": file(
          "import { plan } from './planner.js';",
          "",
          "// why: pure planner, fourteen cases",
          "describe('the planner', () => {});",
        ),
        "src/leasing/index.test.ts": file(
          "import { leasing } from './index.js';",
          "import { fakeQueue } from './testing.js';",
          "import { definition } from './definition.js';",
          "import type { Queue } from './queue.js';",
          "describe('leasing', () => {});",
        ),
      },
    },
    {
      rule: "always-in-scope 8, unbounded wire input",
      before: {},
      failing: {
        "src/contract/x.ts": file(
          "export const a = z.object({",
          "  name: z.string().min(1),",
          "  tags: z.array(z.string().max(10)),",
          "  env: z.record(z.string().max(5), z.string().max(5)),",
          "});",
        ),
      },
      expected: [2, 3, 4].map((n) => `src/contract/x.ts:${n}: ${BOUND}`),
      passing: {
        "src/contract/x.ts": file(
          "export const a = z.object({",
          "  id: z.string().regex(/^[a-z]+$/),",
          "  name: z",
          "    .string()",
          "    .max(NAME_MAX)",
          "    .optional(),",
          "  tags: z.array(z.string().length(4)).max(10),",
          "  // why: the keys are the environment's own names, each value bounded",
          "  env: z.record(z.string().max(5), z.string().max(5)),",
          "});",
        ),
        "src/contract/x.test.ts": file("const loose = z.string();"),
      },
    },
    {
      rule: "always-in-scope 8, unbounded wire input in a contract family folder",
      before: {},
      failing: {
        "src/contract/leases/x.ts": file(
          "export const a = z.object({",
          "  name: z.string(),",
          "});",
        ),
      },
      expected: [`src/contract/leases/x.ts:2: ${BOUND}`],
      passing: {
        "src/contract/leases/x.ts": file(
          "export const a = z.object({",
          "  name: z.string().max(5),",
          "});",
        ),
      },
    },
    {
      // why: PR #1919's first head: the script reads `pmset -g log`, and on Windows the fake
      // pmset is node, which refuses `-g` before the fake's script runs.
      rule: "Windows CI, a fake command",
      before: {
        ".agents/scripts/metrics.mjs": 'import { recordedSleep } from "./sleep.mjs";\n',
        ".agents/scripts/sleep.mjs": 'export const SLEEP_LOG = ["pmset", "-g", "log"];\n',
      },
      failing: {
        "src/lone.test.ts": file(SCRIPT_LINE, "const env = fakeCommandEnv(dir);"),
        "src/metrics.test.ts": file(
          SCRIPT_LINE,
          "writeFakeCommand(",
          "  dir,",
          '  "pmset",',
          "  SOURCE,",
          ");",
          "const env = fakeCommandEnv(dir);",
        ),
      },
      expected: [`src/lone.test.ts:2: ${FAKE}`, `src/metrics.test.ts:2: ${FAKE}`],
      passing: {
        "src/metrics.test.ts": file(
          SCRIPT_LINE,
          'if (process.platform !== "win32") {',
          '  writeFakeCommand(dir, "pmset", SOURCE);',
          "}",
          'writeFakeCommand(dir, "gh", SOURCE);',
          "const env = fakeCommandEnv(dir);",
        ),
        "src/a/unrelated.test.ts": file('writeFakeCommand(dir, "pmset", SOURCE);'),
      },
    },
    {
      // why: PR #1924's first failing head: the script quotes the ADR's Status line, which a
      // Windows checkout ends with `\r`, before the closing quote the test expects.
      rule: "Windows CI, a quoted line of a checked-out file",
      before: {},
      failing: {
        "src/flip.test.ts": file(
          'const SCRIPTS = join(ROOT, ".agents", "scripts");',
          "const adr = (status: string) => `# 0048\\n\\n- **Status:** ${status}; narrows\\n`;",
          'git(root, "clone", "-q", origin, clone);',
          '["still Proposed", `its Status is not Accepted: "- **Status:** Proposed; narrows"`],',
        ),
      },
      expected: [`src/flip.test.ts:4: ${CRLF}`],
      passing: {
        "src/flip.test.ts": file(
          'const SCRIPTS = join(ROOT, ".agents", "scripts");',
          "const adr = (status: string) => `# 0048\\n\\n- **Status:** ${status}; narrows\\n`;",
          'git(root, "clone", "-q", origin, clone);',
          'git(clone, "config", "core.autocrlf", "true");',
          '["still Proposed", `its Status is not Accepted: "- **Status:** Proposed; narrows"`],',
        ),
        "src/written.test.ts": file(
          'const SCRIPTS = join(ROOT, ".agents", "scripts");',
          "const adr = (status: string) => `# 0048\\n\\n- **Status:** ${status}; narrows\\n`;",
          '["still Proposed", `its Status is not Accepted: "- **Status:** Proposed; narrows"`],',
        ),
        // why: a quoted line that more text follows inside the quote, and a line under 12
        // fixed characters, are no CRLF trap; each case passes only while its rule holds.
        "src/quoted.test.ts": file(
          'const SCRIPTS = join(ROOT, ".agents", "scripts");',
          "const adr = (status: string) => `# ${status} ADR\\n\\n- **Status:** ${status}; narrows\\n`;",
          'git(root, "clone", "-q", origin, clone);',
          '["more text", `its Status is: "- **Status:** Proposed; narrows, then more"`],',
          '["a short line", `the title is "# Proposed ADR"`],',
        ),
      },
    },
    {
      // why: PR #1924 at 031fc6a4d3: two merges bypassed the file's git helper, which gave
      // git its identity, and CI's git has none.
      rule: "Windows CI, a git call with no identity",
      before: {},
      failing: {
        "src/merge.test.ts": file(
          SCRIPT_LINE,
          'spawnSync("git", ["merge", "-q", "--no-ff", "main"], { cwd: dir });',
          "execFileSync(",
          '  "git",',
          '  ["commit", "-qm", "x"],',
          ");",
        ),
      },
      expected: [2, 3].map((n) => `src/merge.test.ts:${n}: ${IDENTITY}`),
      passing: {
        "src/merge.test.ts": file(
          SCRIPT_LINE,
          'spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "main"]);',
          'execFileSync("git", ["log", "-1"], { cwd: dir });',
          'git(dir, "commit", "-qm", "through the helper");',
        ),
      },
    },
  ])(
    "$rule: names the rule and what to do on each added line that breaks it, and passes the forms it allows",
    ({ before, failing, expected, passing }) => {
      expect(lint(repo(before, failing))).toEqual({ status: 1, lines: expected });
      expect(lint(repo(before, passing))).toEqual({ status: 0, lines: [] });
    },
  );

  it("always-in-scope 8: passes a declaration the diff moves verbatim from another contract file, and flags a new one", () => {
    const before = {
      "src/contract/a.ts": file(
        "// Old comment.",
        "export const a = z.object({ name: z.string(), tags: z.array(z.string()) });",
        "export const keep = 1;",
      ),
    };
    const after = {
      "src/contract/a.ts": file("export const keep = 1;"),
      "src/contract/b.ts": file(
        "export const a = z.object({",
        "  name: z.string(),",
        "  tags: z.array(z.string()),",
        "});",
        "export const b = z.object({",
        "  label: z.string(),",
        "});",
      ),
    };
    expect(lint(repo(before, after))).toEqual({
      status: 1,
      lines: [`src/contract/b.ts:6: ${BOUND}`],
    });

    const intoFamily = Object.fromEntries(
      Object.entries(after).map(([path, text]) => [path.replace("b.ts", "leases/b.ts"), text]),
    );
    expect(lint(repo(before, intoFamily))).toEqual({
      status: 1,
      lines: [`src/contract/leases/b.ts:6: ${BOUND}`],
    });
    expect(
      lint(
        repo(before, {
          "src/contract/a.ts": file("export const keep = 1;"),
          "src/contract/leases/b.ts": file(
            "export const a = z.object({",
            "  name: z.string(),",
            "  tags: z.array(z.string()),",
            "});",
          ),
        }),
      ),
    ).toEqual({ status: 0, lines: [] });
  });

  it("always-in-scope 8: passes declarations moved out of a source file the split deletes, which git would pair as a rename", () => {
    const declaration = (name: string) =>
      `export const ${name} = z.object({ name: z.string(), tags: z.array(z.string()) });`;
    const dir = repo(
      { "src/contract/schemas.ts": file(declaration("a"), declaration("b"), declaration("c")) },
      { "src/contract/a-schemas.ts": file(declaration("a"), declaration("b")) },
    );
    execFileSync("git", ["rm", "-q", "src/contract/schemas.ts"], { cwd: dir });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--amend", "--no-edit"],
      {
        cwd: dir,
      },
    );

    expect(lint(dir)).toEqual({ status: 0, lines: [] });
  });

  it.each([
    {
      case: "a moved schema that loses a bound on a later line of its chain",
      before: {
        "src/contract/a.ts": file(
          "export const a = z.object({",
          "  name: z",
          "    .string()",
          "    .max(64),",
          "});",
        ),
      },
      after: {
        "src/contract/a.ts": file(""),
        "src/contract/b.ts": file(
          "export const a = z.object({",
          "  name: z",
          "    .string()",
          "    .min(1),",
          "});",
        ),
      },
      line: "src/contract/b.ts:3",
    },
    {
      case: "a new copy in one file of a line bounded in place in another",
      before: {
        "src/contract/a.ts": file("export const a = z.object({", "  name: z.string(),", "});"),
      },
      after: {
        "src/contract/a.ts": file(
          "export const a = z.object({",
          "  name: z.string().max(64),",
          "});",
        ),
        "src/contract/b.ts": file("export const b = z.object({", "  name: z.string(),", "});"),
      },
      line: "src/contract/b.ts:2",
    },
    {
      case: "a second copy of one moved schema",
      before: {
        "src/contract/a.ts": file("export const a = z.object({ name: z.string() });"),
      },
      after: {
        "src/contract/a.ts": file(""),
        "src/contract/b.ts": file("export const a = z.object({ name: z.string() });"),
        "src/contract/c.ts": file("export const a = z.object({ name: z.string() });"),
      },
      line: "src/contract/c.ts:1",
    },
  ])("always-in-scope 8: flags $case", ({ before, after, line }) => {
    expect(lint(repo(before, after))).toEqual({ status: 1, lines: [`${line}: ${BOUND}`] });
  });

  it("testing 5, 6, 7 and 10: passes a split that moves tests unchanged into a new file, and flags a line or an internal import the split adds, and a slow test that reads no device even when the diff removes the same line", () => {
    const dir = repo(
      {
        ...LEASING_INDEX,
        "e2e/queue.test.ts": file("it(", "  'queues',", "  async () => {},", ");"),
        "src/leasing/queue.test.ts": file(
          'import { admit } from "./queue.js";',
          "it('admits', () => {});",
          "it('rejects', () => { expect(admit()).rejects.toBeInstanceOf(Error); });",
        ),
      },
      {
        "src/leasing/queue.test.ts": file(
          'import { admit } from "./queue.js";',
          "it('admits', () => {});",
        ),
        "src/leasing/queue-rejects.test.ts": file(
          'import { admit } from "./queue.js";',
          'import { plan } from "./planner.js";',
          "it('rejects', () => { expect(admit()).rejects.toBeInstanceOf(Error); });",
          "it.skip('plans', () => {});",
        ),
        "e2e/queue.test.ts": file("// emptied"),
        "e2e/slow-queue.test.ts": file("it(", "  'leases',", "  async () => {},", ");"),
      },
    );

    const result = lint(dir);

    expect(result.status).toBe(1);
    expect(result.lines).toEqual([
      `e2e/slow-queue.test.ts:1: ${DEVICE}`,
      `src/leasing/queue-rejects.test.ts:4: ${SKIP}`,
      `src/leasing/queue-rejects.test.ts:2: ${INTERNAL}`,
    ]);
  });

  it("judges only the lines the diff adds in the files given, and never a pattern inside a string or comment", () => {
    const dir = repo(
      { "src/a/old.test.ts": file("it.skip('old', () => {});") },
      {
        "src/a/old.test.ts": file(
          "it.skip('old', () => {});",
          "const fixture = \"it.only('x', () => {}); expect(e).toBeInstanceOf(Error);\";",
          "// it.only('commented out')",
          "const template = `${name} it.skip(`;",
        ),
        "src/a/other.test.ts": file("it.only('focused', () => {});"),
      },
    );

    expect(lint(dir, "src/a/old.test.ts")).toEqual({ status: 0, lines: [] });
    expect(lint(dir)).toEqual({ status: 1, lines: [`src/a/other.test.ts:1: ${SKIP}`] });
  });

  it("in a merge the commit hook judges only the lines the merge adds, not those the merged branch brings or the branch already committed", () => {
    const dir = repo(
      {
        "src/contract/a.ts": file("export const a = 1;"),
        "src/a/old.test.ts": file("it('old', () => {});"),
      },
      { "src/a/mine.test.ts": file("it('mine', () => {});") },
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: dir,
        stdio: "pipe",
      });
    write(dir, {
      "src/a/mine.test.ts": file(
        "it('mine', () => {});",
        "it.skip('committed on the branch', () => {});",
      ),
    });
    git("commit", "-q", "-am", "branch commits its own line");
    git("switch", "-q", "base");
    write(dir, {
      "src/contract/a.ts": file(
        "export const a = 1;",
        "export const b = z.object({ name: z.string() });",
      ),
      "src/a/old.test.ts": file("it('old', () => {});", "it.skip('theirs', () => {});"),
    });
    git("commit", "-q", "-am", "base moves on");
    git("switch", "-q", "work");
    git("merge", "-q", "--no-commit", "--no-ff", "base");
    write(dir, {
      "src/a/mine.test.ts": file(
        "it('mine', () => {});",
        "it.skip('committed on the branch', () => {});",
        "it.only('merged', () => {});",
      ),
    });
    git("add", "-A");

    expect(
      run(dir, "--base", "HEAD", "src/a/mine.test.ts", "src/a/old.test.ts", "src/contract/a.ts"),
    ).toEqual({ status: 1, lines: [`src/a/mine.test.ts:3: ${SKIP}`] });
  });
});
