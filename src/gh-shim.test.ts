import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
function shim(
  args: string[],
  options: { input?: string; exit?: number; agent?: string; tmp?: string } = {},
) {
  const gh = fakeGh();
  const env: NodeJS.ProcessEnv = { ...gh.env };
  delete env["SIMLOCK_GH_AGENT"];
  if (options.exit !== undefined) env["FAKE_GH_EXIT"] = String(options.exit);
  if (options.agent !== undefined) env["SIMLOCK_GH_AGENT"] = options.agent;
  if (options.tmp !== undefined)
    Object.assign(env, { TMPDIR: options.tmp, TMP: options.tmp, TEMP: options.tmp });
  const result = spawnSync(process.execPath, [SHIM, ...args], {
    encoding: "utf8",
    input: options.input ?? "",
    env,
  });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout, calls: gh.calls() };
}

function bodyFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "gh-shim-body-")), "body.md");
  writeFileSync(file, body);
  return file;
}

describe("gh-shim.mjs", () => {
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

  it("reads a payload or a query from a file, as gh would, before it judges the call", () => {
    const file = (text: string) => bodyFile(text);
    const refused = (args: string[], input?: string) =>
      shim(args, { agent: "implementer", ...(input !== undefined && { input }) }).status === 1;

    expect(
      refused(["api", "-X", "PATCH", "repos/o/r/issues/5", `--input=${file('{"labels": []}')}`]),
    ).toBe(true);
    expect(
      refused(["api", "-X", "PATCH", "repos/o/r/issues/5", "--input", "-"], '{"Labels": ["x"]}'),
    ).toBe(true);
    expect(refused(["api", "-X", "PATCH", "repos/o/r/issues/5", "--input", "/no/such.json"])).toBe(
      true,
    );
    expect(
      refused([
        "api",
        "graphql",
        "-F",
        `query=@${file('mutation { clearLabelsFromLabelable(input: {labelableId: "I"}) { clientMutationId } }')}`,
      ]),
    ).toBe(true);
    expect(refused(["api", "graphql", "-F", "query=@/no/such.graphql"])).toBe(true);
    expect(
      refused(["api", "-X", "PATCH", "repos/o/r/issues/5", "--input", file('{"title": "x"}')]),
    ).toBe(false);
    expect(refused(["api", "graphql", "-F", `query=@${file("query { viewer { login } }")}`])).toBe(
      false,
    );
  });
});
