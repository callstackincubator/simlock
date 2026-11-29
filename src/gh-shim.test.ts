import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BASH,
  fakeCommandEnv,
  scriptCommand,
  writeFakeCommand,
} from "./test-support/fake-command.js";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "scripts");
const SHIM = join(SCRIPTS, "gh-shim.mjs");
const FOOTER = "*Written by an agent.*";

// why: the real gh's stand-in records each call it gets, so a test sees what was posted.
const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, stdin }) + "\n");
const named = args[args.indexOf("--body-file") + 1];
if (args.includes("--body-file") && named !== "-" && fs.existsSync(named)) fs.writeFileSync(process.env.FAKE_GH_LOG + ".body", fs.readFileSync(named));
process.stdout.write("posted\n");
process.exit(Number(process.env.FAKE_GH_EXIT ?? 0));
`;

interface Call {
  readonly args: string[];
  readonly stdin: string;
}

function fakeGh(): { env: NodeJS.ProcessEnv; calls: () => Call[]; bodyFile: () => string | null } {
  const dir = mkdtempSync(join(tmpdir(), "gh-shim-"));
  writeFakeCommand(dir, "gh", FAKE_GH);
  const log = join(dir, "calls.jsonl");
  return {
    bodyFile: () => (existsSync(`${log}.body`) ? readFileSync(`${log}.body`, "utf8") : null),
    env: { ...process.env, ...fakeCommandEnv(dir), FAKE_GH_LOG: log },
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Call)
        : [],
  };
}

// why: the shim as `.agents/shims/gh` starts it, with the fake as the next gh on PATH.
function shim(args: string[], options: { input?: string; exit?: number } = {}) {
  const gh = fakeGh();
  const result = spawnSync(process.execPath, [SHIM, ...args], {
    encoding: "utf8",
    input: options.input ?? "",
    env: { ...gh.env, ...(options.exit !== undefined && { FAKE_GH_EXIT: String(options.exit) }) },
  });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout, calls: gh.calls() };
}

function bodyFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "gh-shim-body-")), "body.md");
  writeFileSync(file, body);
  return file;
}

describe("gh-shim.mjs", () => {
  const handoff = (blocked = "nothing") =>
    `## Handoff\n\n**Done:** two cycles, green.\n**Not done:** the rest.\n**Findings:** none.\n**Blocked on:** ${blocked}\n\n${FOOTER}\n`;
  const triage = [
    "## Reproduction",
    "`src/a.test.ts` fails.",
    "## Root cause",
    "Defect: `src/a.ts:12` drops the lease.",
    "## Simplest fix",
    "Keep it.",
    "## Alternatives rejected",
    "- a — no",
    "## Risk",
    "- b",
    "## Fast track",
    "- Defect: yes",
    "- Fix tried: yes",
    "- Nothing public added or broken: yes",
    "- No ADR or rule changed: yes",
    "- One fix: no — agent-device could carry the fix",
    "",
    FOOTER,
  ].join("\n");

  it.each([
    ["no footer", "Done.", "ends with the line `*Written by an agent.*`"],
    ["a handoff part missing", handoff().replace("**Findings:** none.\n", ""), "has four parts"],
    [
      "handoff parts out of order",
      handoff().replace(
        "**Done:** two cycles, green.\n**Not done:** the rest.",
        "**Not done:** the rest.\n**Done:** x",
      ),
      "has four parts",
    ],
    [
      "a handoff over 150 words",
      handoff().replace("the rest.", "word ".repeat(150)),
      "the budget is 150",
    ],
    [
      "a triage report without Risk",
      triage.replace("## Risk\n- b\n", ""),
      "a triage report has the sections",
    ],
    [
      "a root cause without path:line",
      triage.replace("`src/a.ts:12`", "the queue"),
      "names the file and line",
    ],
    ["four alternatives", triage.replace("- a — no", "- a\n- b\n- c\n- d"), "at most three lines"],
    [
      "a triage report over 300 words",
      triage.replace("Keep it.", "word ".repeat(300)),
      "the budget is 300",
    ],
    [
      "a triage report without Fast track",
      triage.replace(/## Fast track\n(?:- .*\n)+/, ""),
      "a triage report has the sections",
    ],
    [
      "a Fast track line missing",
      triage.replace("- Fix tried: yes\n", ""),
      "holds these five lines",
    ],
    [
      "a Fast track no without its reason",
      triage.replace("no — agent-device could carry the fix", "no"),
      "holds these five lines",
    ],
    [
      "a two-line Spec updated",
      `Spec updated: Scope.\nAnd Tests.\n\n${FOOTER}`,
      "one line and the footer",
    ],
    [
      "a review note on two lines",
      `## Review notes\n\nNot blocking.\n\n- spec: src/a.ts:1 x\n  and more\n\n${FOOTER}`,
      "one bullet on one line",
    ],
  ])("refuses a body with %s", (_, body, reason) => {
    const result = shim(["issue", "comment", "9", "--body-file", bodyFile(body)]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.calls).toEqual([]);
  });

  it.each([
    ["a handoff", handoff("the maintainer's answer on the timeout")],
    ["a triage report", triage],
    [
      "a triage report whose Fast track reasons take it past 300 words",
      triage
        .replace("Keep it.", "word ".repeat(290))
        .replace("could carry the fix", "word ".repeat(40)),
    ],
    ["a superseding triage report", `Supersedes the report above.\n\n${triage}`],
    ["a Spec updated line", `Spec updated: Scope and Tests.\n\n${FOOTER}`],
    [
      "review notes",
      `## Review notes\n\nNot blocking.\n\n- spec: src/a.ts:1 x\n- code: y\n\n_Written by an agent._`,
    ],
  ])("posts %s in its shape", (_, body) => {
    const args = ["pr", "comment", "9", "--body-file", bodyFile(body)];

    expect(shim(args)).toEqual({
      status: 0,
      stderr: "",
      stdout: "posted\n",
      calls: [{ args, stdin: "" }],
    });
  });

  it("reads the body from every place gh takes it", () => {
    const good = `Done.\n\n${FOOTER}`;
    const json = (body: unknown) => {
      const file = join(mkdtempSync(join(tmpdir(), "gh-shim-json-")), "payload.json");
      writeFileSync(file, JSON.stringify({ body }));
      return file;
    };
    const posts = (args: string[], input?: string) =>
      shim(args, input === undefined ? {} : { input }).calls.length === 1;

    expect(posts(["issue", "comment", "9", "--body", good])).toBe(true);
    expect(posts(["issue", "comment", "9", "-b", good])).toBe(true);
    expect(posts(["pr", "create", "--draft", "--body", "Done."])).toBe(false);
    expect(posts(["pr", "create", "--draft", "-b", "Done."])).toBe(false);
    expect(posts(["issue", "edit", "9", `--body=${good}`])).toBe(true);
    expect(posts(["issue", "edit", "9", "--body=Done."])).toBe(false);
    expect(posts(["pr", "edit", "9", "-F", bodyFile(good)])).toBe(true);
    expect(posts(["pr", "edit", "9", "-F", bodyFile("Done.")])).toBe(false);
    expect(posts(["issue", "close", "9", "--comment", good])).toBe(true);
    expect(posts(["issue", "close", "9", "-c", "Done."])).toBe(false);
    expect(
      posts(["api", "-X", "PATCH", "repos/o/r/pulls/9", "-F", `body=@${bodyFile(good)}`]),
    ).toBe(true);
    expect(
      posts(["api", "-X", "PATCH", "repos/o/r/pulls/9", "-F", `body=@${bodyFile("Done.")}`]),
    ).toBe(false);
    expect(posts(["api", "repos/o/r/issues/9/comments", "-f", `body=${good}`])).toBe(true);
    expect(posts(["api", "repos/o/r/issues/9/comments", "-f", "body=Done."])).toBe(false);
    expect(posts(["api", "repos/o/r/issues/9/comments", "--raw-field", "body=@Done."])).toBe(false);
    expect(posts(["api", "-X", "PATCH", "repos/o/r/issues/9", "--input", json(good)])).toBe(true);
    expect(posts(["api", "-X", "PATCH", "repos/o/r/issues/9", "--input", json("Done.")])).toBe(
      false,
    );
  });

  it("checks a body that comes on stdin, and hands the same bytes to gh", () => {
    const good = `Done.\n\n${FOOTER}\n`;
    const args = ["issue", "comment", "9", "--body-file", "-"];
    const payload = JSON.stringify({ body: good });

    expect(shim(args, { input: good }).calls).toEqual([{ args, stdin: good }]);
    expect(shim(args, { input: "Done.\n" })).toMatchObject({ status: 1, calls: [] });
    expect(
      shim(["api", "repos/o/r/issues/9/comments", "--input", "-"], { input: payload }).calls,
    ).toEqual([{ args: ["api", "repos/o/r/issues/9/comments", "--input", "-"], stdin: payload }]);
    expect(
      shim(["api", "repos/o/r/issues/9/comments", "--input", "-"], {
        input: JSON.stringify({ body: "Done." }),
      }),
    ).toMatchObject({ status: 1, calls: [] });
  });

  it.each([
    [["pr", "view", "9", "--json", "body"]],
    [["issue", "list", "--label", "bug:new"]],
    [["issue", "edit", "9", "--add-label", "bug:needs-info"]],
    [["pr", "review", "9", "--body", "Done."]],
    [["api", "repos/o/r/pulls", "-f", "title=Done.", "-F", "draft=true"]],
    [["api", "graphql", "-f", "query={ viewer { login } }"]],
    [["api", "repos/o/r/git/refs", "--input", bodyFile('{"ref": "refs/heads/x"}')]],
    [["api", "repos/o/r/git/refs", "--input", bodyFile("not json")]],
    [["issue", "comment", "9", "--body-file", "/no/such/file.md"]],
    [["run", "list", "--limit", "5"]],
  ])("hands %j to gh as it is, with gh's exit code", (args) => {
    expect(shim(args, { exit: 4 })).toEqual({
      status: 4,
      stderr: "",
      stdout: "posted\n",
      calls: [{ args, stdin: "" }],
    });
  });

  it("passes gh the input of a call that posts no body from it", () => {
    const args = ["api", "graphql", "--input", "-"];
    const query = JSON.stringify({ query: "{ viewer { login } }" });

    expect(shim(args, { input: query }).calls).toEqual([{ args, stdin: query }]);
  });

  // why: session-env.sh is what puts the shim first; the shell then finds `gh` there, and the
  // shim finds the next one.
  it("is the gh a session's shell runs once session-env.sh has run, and runs the next gh on PATH", () => {
    const gh = fakeGh();
    const good = `Done.\n\n${FOOTER}`;
    const envFile = join(mkdtempSync(join(tmpdir(), "gh-shim-env-")), "env.sh");
    const [command, commandArgs] = scriptCommand(join(SCRIPTS, "session-env.sh"), []);
    const started = spawnSync(command, commandArgs, {
      encoding: "utf8",
      input: JSON.stringify({ session_id: "s1" }),
      env: { ...gh.env, CLAUDE_ENV_FILE: envFile },
    });
    const run = (line: string) =>
      spawnSync(BASH, ["-c", `. "$ENV_FILE"; . "$ENV_FILE"; ${line}`], {
        encoding: "utf8",
        env: { ...gh.env, ENV_FILE: envFile.replaceAll("\\", "/"), GOOD: good },
      });

    expect(started).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(run("command -v gh").stdout.trim()).toMatch(/\.agents\/shims\/gh$/);
    const once = spawnSync(BASH, ["-c", '. "$ENV_FILE"; echo "$PATH"'], {
      encoding: "utf8",
      env: { ...gh.env, ENV_FILE: envFile.replaceAll("\\", "/") },
    }).stdout;
    expect(once.split(":")[0]).toMatch(/\.agents\/shims$/);
    expect(run('echo "$PATH"').stdout).toBe(once);
    expect(run("gh issue comment 9 --body Done.")).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("ends with the line `*Written by an agent.*`"),
    });
    expect(gh.calls()).toEqual([]);
    expect(run(`gh issue comment 9 --body "$GOOD" && echo $CLAUDE_SESSION_ID`).stdout).toBe(
      "posted\ns1\n",
    );
    expect(gh.calls()).toEqual([{ args: ["issue", "comment", "9", "--body", good], stdin: "" }]);
  });

  it("says so when no gh but the shim is on PATH, and posts nothing", () => {
    const empty = mkdtempSync(join(tmpdir(), "gh-shim-none-"));
    const result = spawnSync(process.execPath, [SHIM, "pr", "view", "9"], {
      encoding: "utf8",
      env: { ...process.env, PATH: [join(SCRIPTS, "..", "shims"), empty].join(delimiter) },
    });

    expect(result.status).toBe(127);
    expect(result.stderr).toBe(
      `gh: no gh on PATH besides ${join(SCRIPTS, "..", "shims")} (ENOENT)\n`,
    );
  });

  // why: a pipe gives its bytes once; Windows' node opens neither /dev/stdin nor a `<(...)` name.
  it.skipIf(process.platform === "win32")(
    "hands gh the same bytes of a body read from /dev/stdin or a <(...) pipe, which it read to check",
    () => {
      const good = `Done.\n\n${FOOTER}\n`;
      const viaStdin = fakeGh();
      const fromDevice = spawnSync(
        process.execPath,
        [SHIM, "issue", "comment", "9", "--body-file", "/dev/stdin"],
        { encoding: "utf8", input: good, env: viaStdin.env },
      );
      const viaPipe = fakeGh();
      const fromPipe = spawnSync(
        BASH,
        ["-c", `"$NODE" "$SHIM" issue comment 9 --body-file <(printf '%s' "$GOOD")`],
        { encoding: "utf8", env: { ...viaPipe.env, NODE: process.execPath, SHIM, GOOD: good } },
      );
      const bad = fakeGh();
      const refused = spawnSync(
        process.execPath,
        [SHIM, "issue", "comment", "9", "--body-file", "/dev/stdin"],
        { encoding: "utf8", input: "Done.\n", env: bad.env },
      );

      expect(fromDevice.status).toBe(0);
      expect(viaStdin.bodyFile()).toBe(good);
      expect(viaStdin.calls()[0]?.args.at(-1)).not.toBe("/dev/stdin");
      expect(fromPipe.status).toBe(0);
      expect(viaPipe.bodyFile()).toBe(good);
      expect(refused.status).toBe(1);
      expect(bad.calls()).toEqual([]);
    },
  );
});
