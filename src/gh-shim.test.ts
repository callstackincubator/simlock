import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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
  const handoff = (blocked = "nothing") =>
    `## Handoff\n\n**Done:** two cycles, green.\n**Not done:** the rest.\n**Findings:** none.\n**Blocked on:** ${blocked}\n\n${FOOTER}\n`;
  const triage = [
    "## Reproduction",
    "Seen on: tool output (`sdkmanager --list`)",
    "Commit 1a9dfb868.",
    "`src/a.test.ts` fails.",
    "## Cases",
    "- `--os 34` — pinned: `src/a.test.ts`, row 1",
    "- `--os 32` — not a defect: no image exists at 32",
    "## Root cause",
    "Defect: `src/a.ts:12` drops the lease.",
    "## Same cause elsewhere",
    "Searched: `kind: entry.spec` → 2 hits",
    "- `src/b.ts:36` — filed: #12",
    "## Simplest fix",
    "Keep it.",
    "## Alternatives rejected",
    "- a — no",
    "## Risk",
    "- b",
    "## Fast track",
    "- Fix tried: yes",
    "- One component: yes",
    "- Nothing public broken: yes",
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
      "a triage report without Cases",
      triage.replace(/## Cases\n(?:- .*\n)+/, ""),
      "a triage report has the sections",
    ],
    [
      "a Seen on that is none of the three words",
      triage.replace("Seen on: tool output (`sdkmanager --list`)", "Seen on: Redroid on Colima."),
      "starts `Seen on: device`",
    ],
    [
      "a Seen on word that only starts like one of the three",
      triage.replace("Seen on: tool output", "Seen on: devices we own"),
      "starts `Seen on: device`",
    ],
    [
      "a triage report that names no commit",
      triage.replace("Commit 1a9dfb868.\n", ""),
      "holds a line `Commit <sha>.`",
    ],
    [
      "a case that ends in none of the three ways",
      triage.replace("not a defect: no image exists at 32", "checked later"),
      "one bullet per command, input or symptom",
    ],
    [
      "a Cases section with no bullet",
      triage.replace(/(## Cases\n)(?:- .*\n)+/, "$1None.\n"),
      "one bullet per command, input or symptom",
    ],
    [
      "no search under Same cause elsewhere",
      triage.replace("Searched: `kind: entry.spec` → 2 hits\n", ""),
      "holds a line `Searched:",
    ],
    [
      "a site with no outcome",
      triage.replace("filed: #12", "looks wrong too"),
      "holds a line `Searched:",
    ],
    [
      "an Escaped comment with a class of its own",
      `## Escaped\n\nOrigin: #12 feature task\nClass: sloppy\nMissed by: spec\n\n${FOOTER}`,
      "holds `Class:` with one of",
    ],
    [
      "an Escaped comment with no origin and an unknown stage",
      `## Escaped\n\nClass: surface\nMissed by: nobody\n\n${FOOTER}`,
      "holds `Missed by:` with one of",
    ],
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
      "the last line of a maintainer's answer on a comment that is not one",
      "Done.\n\n_The maintainer's answer, relayed by an agent._",
      "ends with the line `*Written by an agent.*`",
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
        .replace("Keep it.", "word ".repeat(280))
        .replace("could carry the fix", "word ".repeat(40)),
    ],
    [
      "a triage report whose Cases and other sites take it past 300 words",
      triage
        .replace("Keep it.", "word ".repeat(280))
        .replace("no image exists at 32", "word ".repeat(40))
        .replace(
          "- `src/b.ts:36` — filed: #12",
          `- ${"word ".repeat(40)}— unaffected: reads the tag`,
        ),
    ],
    ["a superseding triage report", `Supersedes the report above.\n\n${triage}`],
    [
      "an Escaped comment",
      `## Escaped\n\nOrigin: #12 feature task\nClass: surface\nMissed by: spec\nA Shown on cell.\n\n${FOOTER}`,
    ],
    ["a Spec updated line", `Spec updated: Scope and Tests.\n\n${FOOTER}`],
    [
      "a maintainer's answer, which ends with its own line",
      "## Answer\n\n**A** — Grow it. → continue\n\n_The maintainer's answer, relayed by an agent._",
    ],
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

  // why: the label rules see gh's arguments after the shell expanded them, so every form below
  // is one argv; the ones the tool guard could not read from shell text (review of PR #1950,
  // round 2, R4) are among them.
  const LABEL_WRITES = (label: string): string[][] => [
    ["issue", "edit", "5", "--remove-label", label],
    [
      "issue",
      "edit",
      "5",
      "--add-label",
      "bug:blocked",
      "--remove-label",
      `bug:ready,${label.toUpperCase()}`,
    ],
    ["pr", "edit", "9", `--remove-label=${label}`],
    ["label", "delete", label],
    ["label", "edit", "--name", "x", label],
    ["label", "create", "x"],
    ["api", "-X", "DELETE", `repos/o/r/issues/5/labels/${label}`],
    [
      "api",
      "-X=DELETE",
      `/repos/o/r/issues/5/labels/${encodeURIComponent(label).replaceAll("-", "%2D")}?x=1`,
    ],
    ["api", "--method", "PUT", "repos/o/r/issues/5/labels", "-f", "labels[]=bug:blocked"],
    ["api", "repos/o/r/issues/5", "-F", "labels[]"],
    ["api", "repos/o/r/issues/5", "-flabels[]=bug:blocked"],
    ["api", "-X", "PATCH", `repos/o/r/labels/${label}`, "-f", "new_name=x"],
    [
      "api",
      "graphql",
      "-f",
      'query=mutation { removeLabelsFromLabelable(input: {labelableId: "I_5", labelIds: ["LA_x"]}) { clientMutationId } }',
    ],
    [
      "api",
      "graphql",
      "-f",
      'query=mutation { updateIssue(input: {id: "I_5", labelIds: []}) { clientMutationId } }',
    ],
    [
      "api",
      "graphql",
      "-f",
      'query=mutation { deleteLabel(input: {id: "LA_x"}) { clientMutationId } }',
    ],
    ["-R", "o/r", "issue", "edit", "5", "--remove-label", label],
    ["--repo", "o/r", "label", "delete", label],
    ["api", "-iXDELETE", `repos/o/r/issues/5/labels/${label}`],
    ["--hostname", "github.com", "api", "-i", "-X", "DELETE", `repos/o/r/labels/${label}`],
  ];

  it.each([...LABEL_WRITES("fast-track"), ...LABEL_WRITES("fast-track-review")])(
    "refuses a sub-agent's label write %j, and posts nothing",
    (...args) => {
      const result = shim(args, { agent: "implementer" });

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^Refused: .*fast-track/);
      expect(result.calls).toEqual([]);
    },
  );

  it.each([
    [["co", "5"]],
    [["alias", "set", "rm-hold", "issue edit $1 --remove-label fast-track"]],
    [["rm-hold", "5"]],
  ])("refuses a sub-agent's alias %j, which could stand for any call", (args) => {
    const result = shim(args, { agent: "implementer" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a sub-agent runs gh's own commands only");
    expect(result.calls).toEqual([]);
  });

  it("lets a sub-agent run an installed extension, and the main session an alias", () => {
    const data = mkdtempSync(join(tmpdir(), "gh-shim-data-"));
    mkdirSync(join(data, "extensions", "gh-stack"), { recursive: true });
    const gh = fakeGh();
    const run = (args: string[], agent?: string) => {
      const env: NodeJS.ProcessEnv = { ...gh.env, GH_DATA_DIR: data };
      delete env["SIMLOCK_GH_AGENT"];
      if (agent !== undefined) env["SIMLOCK_GH_AGENT"] = agent;
      return spawnSync(process.execPath, [SHIM, ...args], { encoding: "utf8", env }).status;
    };

    expect(run(["stack", "sync"], "implementer")).toBe(0);
    expect(run(["co", "5"])).toBe(0);
  });

  it.each([
    [["-R", "o/r", "issue", "comment", "9", "--body", "Done."]],
    [["--repo=o/r", "pr", "comment", "9", "-bDone."]],
    [["api", "repos/o/r/issues/9/comments", "-fbody=Done."]],
    [["api", "-if", "body=Done.", "repos/o/r/issues/9/comments"]],
    [["api", "--field=body=Done.", "repos/o/r/issues/9/comments"]],
  ])("refuses a body behind global or glued flags, %j, in any session", (args) => {
    const result = shim(args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ends with the line `*Written by an agent.*`");
    expect(result.calls).toEqual([]);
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

  it("passes a payload on stdin to gh with the same bytes once it judged it", () => {
    const payload = '{"title": "x"}';
    const args = ["api", "-X", "PATCH", "repos/o/r/issues/5", "--input", "-"];

    expect(shim(args, { agent: "reviewer", input: payload }).calls).toEqual([
      { args, stdin: payload },
    ]);
  });

  // why: the label calls delivery stages made in the 28 days to 2026-11-29 (transcripts).
  it.each([
    [
      [
        "issue",
        "edit",
        "1051",
        "--add-label",
        "bug:needs-info",
        "--remove-label",
        "bug:new",
        "--remove-assignee",
        "@me",
      ],
    ],
    [["issue", "edit", "5", "--remove-label", "fast-track-reviewed"]],
    [["pr", "edit", "1217", "--add-label", "needs-hardware"]],
    [
      [
        "issue",
        "create",
        "--label",
        "bug:new",
        "--label",
        "flaky-test",
        "--title",
        "x",
        "--body",
        `x\n\n${FOOTER}`,
      ],
    ],
    [["issue", "view", "1719", "--json", "labels,assignees"]],
    [["label", "list", "--limit", "100"]],
    [["api", "repos/o/r/issues/1409/timeline", "--jq", ".[]"]],
    [["api", "-X", "GET", "search/issues", "-f", "q=repo:o/r label:fast-track"]],
    [["api", "repos/o/r/labels/fast-track-review"]],
    [["api", "-X", "PATCH", "repos/o/r/issues/5", "-f", "title=x"]],
    [
      [
        "api",
        "graphql",
        "-f",
        'query=query { repository(owner: "o", name: "r") { issue(number: 5) { labels(first: 9) { nodes { name } } } } }',
      ],
    ],
  ])("lets a sub-agent make the label call %j", (args) => {
    expect(shim(args, { agent: "implementer" })).toMatchObject({ status: 0, calls: [{ args }] });
  });

  it("applies no label rule to a call outside a sub-agent", () => {
    // why: on Windows the fake gh is a copy of node, which reads a first `-R` as its own option.
    const reachable = LABEL_WRITES("fast-track").filter(
      (args) => process.platform !== "win32" || !args[0]?.startsWith("-"),
    );
    for (const args of reachable) {
      expect(shim(args)).toMatchObject({ status: 0, calls: [{ args }] });
    }
  });

  // why: the review of PR #1950, round 2 (R1): a refusal exited before the copy was removed.
  it.skipIf(process.platform === "win32")(
    "removes the copy of a body read from /dev/stdin on every exit, a refusal included",
    () => {
      const tmp = mkdtempSync(join(tmpdir(), "gh-shim-tmp-"));
      const args = ["issue", "comment", "9", "--body-file", "/dev/stdin"];

      expect(shim(args, { input: "Done.\n", tmp }).status).toBe(1);
      expect(shim(args, { input: `Done.\n\n${FOOTER}\n`, tmp }).status).toBe(0);
      expect(readdirSync(tmp)).toEqual([]);
    },
  );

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
