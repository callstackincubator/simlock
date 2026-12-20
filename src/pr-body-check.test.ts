import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
  "pr-body-check.mjs",
);

const COUNTS =
  "Spec review: 1 blocking, 1 fixed, 0 notes. Code review: skipped. Claims review: 2 blocking, 1 fixed, 1 note.";
const FOOTER = "*Written by an agent.*";

function check(body: string, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "pr-body-")), "body.md");
  writeFileSync(file, body);
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "--body-file", file, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

interface GitHub {
  readonly origin?: boolean;
  // why: the directory the script's git commands run in; a case about commit ancestry gives a
  // scratch repository, since CI's unit job checks the repo out one commit deep.
  readonly cwd?: string;
  readonly comments?: readonly string[];
  // why: what each other `repos/o/r/<path>` answers; null is GitHub's 404.
  readonly routes?: Readonly<Record<string, unknown>>;
}

function fromGitHub(pull: object, options: GitHub = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pr-body-gh-"));
  const routes: Record<string, unknown> = { "pulls/7": pull, ...options.routes };
  // why: the comments endpoint answers only when the test says so, so a case with no
  // `comments` proves the script never asked for them (a chore branch has no ledger).
  if (options.comments !== undefined) {
    routes["issues/7/comments -f per_page=100"] = options.comments.map((body) => ({ body }));
  }
  writeFileSync(join(dir, "routes.json"), JSON.stringify(routes));
  writeFakeCommand(
    dir,
    "gh",
    `#!/usr/bin/env node
const routes = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(join(dir, "routes.json"))}, "utf8"));
const args = process.argv.slice(2);
const key = args.join(" ").replace(/^api -X GET repos\\/o\\/r\\//, "");
if (args[0] !== "api" || !(key in routes)) {
  process.stderr.write("fake gh: unexpected: " + args.join(" ") + "\\n");
  process.exit(9);
}
if (routes[key] === null) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(routes[key]));
`,
  );
  const env = {
    ...process.env,
    ...fakeCommandEnv(dir),
    GH_REPO: "o/r",
    GITHUB_ACTIONS: "",
  };
  let cwd = options.cwd;
  if (options.origin === true) {
    delete (env as { GH_REPO?: string }).GH_REPO;
    cwd = join(dir, "clone");
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd });
  }
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "7"], { cwd, encoding: "utf8", env });
    return { status: 0, lines: stdout.split("\n").filter((l) => l !== "") };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter((l) => l !== "") };
  }
}

// why: an issue with no Done when, no parent and no stack, for cases about other rules.
const LONE_ISSUE = { "issues/7": { body: "" }, "issues/7/parent": null };

// why: two commits of our own, so a case about ancestry does not read this clone's history,
// which CI's unit job fetches one commit deep.
function scratchRepo(path = "a"): { dir: string; head: string; older: string } {
  const dir = mkdtempSync(join(tmpdir(), "pr-body-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), "1\n");
  git("add", path);
  git("commit", "-qm", "one");
  const older = git("rev-parse", "HEAD");
  writeFileSync(join(dir, path), "2\n");
  git("commit", "-qam", "two");
  return { dir, head: git("rev-parse", "HEAD"), older };
}

const valid = [
  "Closes #12",
  "",
  "### Status",
  "Implement: done",
  "",
  "- [x] a Done when line",
  "",
  "## Assumptions",
  "",
  "none",
  "",
  "## Review",
  "",
  COUNTS,
  "Rounds: 1. Tokens: 3.2M.",
  "Assessment: complete",
  "",
  "Rejected:",
  "",
  "- claims: a claim — the doc is right",
  "",
  FOOTER,
  "",
].join("\n");

const RAN = "0 blocking, 0 fixed, 0 notes";
const SEEN_BODY = valid.replace(
  COUNTS,
  `Spec review: ${RAN}. Code review: ${RAN}. Claims review: ${RAN}.`,
);

function held(said: string) {
  return (
    `pr-body: ${said}: add a test under e2e/slow-*, a recorded fixture under a fixtures/ or ` +
    'recordings/ folder of src/, or a line "No hardware test: <reason>" (testing rule 9)'
  );
}

// why: each head is a commit of its own on one base, which holds a fixture a head may delete.
function seenOnRepo() {
  const repo = mkdtempSync(join(tmpdir(), "pr-body-seen-"));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  const write = (file: string) => {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    writeFileSync(join(repo, file), `${file}\n`);
  };
  git("init", "-q");
  write("src/drivers/ios/fixtures/old.json");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const headWith = (files: string[], deleted: string[] = []) => {
    git("checkout", "-q", "--detach", base);
    for (const file of files) write(file);
    for (const file of deleted) git("rm", "-q", file);
    git("add", ".");
    git("commit", "-qm", "head");
    return git("rev-parse", "HEAD");
  };
  return { repo, base, headWith };
}

// why: a case starts the script and git many times; its longest takes 10 s alone on a Windows PC
// and more than 20 s under a full run there, where it is 1 s elsewhere.
describe("pr-body-check.mjs", { timeout: 60_000 }, () => {
  const quality = {
    acceptance: "10000000-0000-4000-8000-000000000001",
    discovery: "10000000-0000-4000-8000-000000000002",
    docs: "10000000-0000-4000-8000-000000000003",
    owed: "gate",
  };
  it("author-only proof is limited to the exact editorial head on a direct docs branch", () => {
    const head = "d".repeat(40);
    const body = valid.replace(COUNTS, `Editorial checked: ${head}`);
    const verify = (branch: string, kind: string, sha = head) =>
      check(body, "--branch", branch, "--kind", kind, "--head", sha);
    expect(verify("docs/typo", "docs-only").status).toBe(0);
    expect(verify("docs/typo", "docs-only", "a".repeat(40)).status).toBe(1);
    expect(verify("task/12", "docs-only").status).toBe(1);
    expect(verify("docs/typo", "full").status).toBe(1);
  });
  it("checks a routed editorial receipt against the branch, base and actual pages", () => {
    const checkPage = (
      path: string,
      mismatch?: "receipt" | "branch" | "base",
      done = "verified",
    ) => {
      const { dir, head, older } = scratchRepo(path);
      const state = {
        branch: mismatch === "branch" ? "task/7" : "bug/7",
        done,
        gate: { refusal: "CI not green" },
        rounds: done === "review" ? [`fix-check:external:${head}`] : [],
        checkedBase: mismatch === "base" ? head : older,
        commit: head,
        quality: {
          flow: "journey",
          scope: "editorial",
          head,
          base: older,
          owed: "gate",
          editorial: mismatch === "receipt" ? undefined : quality.acceptance,
        },
      };
      const body = valid
        .replace("Closes #12", "Closes #7")
        .replace("Implement: done", `Routing: balanced\nState: ${JSON.stringify(state)}`)
        .replace(COUNTS, `Editorial checked: ${head}`);
      return fromGitHub(
        { body, head: { ref: "bug/7", sha: head }, base: { sha: older } },
        { cwd: dir, routes: LONE_ISSUE },
      );
    };
    expect(checkPage("docs/internal/EVENTS.md")).toEqual({ status: 0, lines: [] });
    expect(checkPage("docs/internal/EVENTS.md", undefined, "gate").status).toBe(0);
    expect(checkPage("docs/internal/EVENTS.md", undefined, "review").status).toBe(0);
    expect(checkPage("docs/internal/EVENTS.md", "receipt", "gate").status).toBe(1);
    expect(checkPage("docs/internal/EVENTS.md", "receipt").status).toBe(1);
    expect(checkPage("docs/internal/EVENTS.md", "branch").status).toBe(1);
    expect(checkPage("docs/internal/EVENTS.md", "base").status).toBe(1);
    expect(checkPage("docs/internal/agent-rules/delivery.md").status).toBe(1);
    expect(checkPage("docs/internal/adr/policy.md").status).toBe(1);
    expect(checkPage("src/bus/index.ts").status).toBe(1);
  });

  it("holds routed deliveries without acceptance and docs on the PR head", () => {
    const head = "a".repeat(40);
    const checkAt = (sha: string, docs = quality.docs) =>
      check(
        valid.replace(
          "Implement: done",
          `State: ${JSON.stringify({ commit: head, quality: { ...quality, head: sha, docs } })}`,
        ),
        "--head",
        head,
      );
    expect(checkAt("b".repeat(40)).lines.join(" ")).toContain("acceptance");
    expect(checkAt(head).status).toBe(0);
    expect(checkAt(head, "pass").status).toBe(1);
    expect(checkAt(head, quality.acceptance).status).toBe(1);
  });

  it("checks only the live status, ignores examples and detects a lost routed state", () => {
    const head = "a".repeat(40);
    const state = `State: ${JSON.stringify({ commit: head, quality: { ...quality, head, pending: { stage: "docs" } } })}`;
    const example = "\n```\nState: {}\n```\n";
    const candidate = valid.replace("Implement: done", "Routing: balanced\n" + example + state);
    expect(check("State: {}\n" + candidate, "--head", head).status).toBe(1);
    expect(check(candidate.replace(state, ""), "--head", head).status).toBe(1);
    expect(
      check("State: " + JSON.stringify({ quality: { head } }) + "\n" + valid, "--head", head)
        .status,
    ).toBe(0);
  });

  it("checks review and required hardware against the same candidate as the specialist results", () => {
    const head = "a".repeat(40);
    const stale = "b".repeat(40);
    const gate = (commit: string, device: string) =>
      check(
        valid.replace(
          "Implement: done",
          `State: ${JSON.stringify({ commit, hardware: "3", lane: { ok: true, head: device }, quality: { ...quality, head } })}`,
        ),
        "--head",
        head,
        "--merge-target",
      );
    expect(gate(stale, head).status).toBe(1);
    expect(gate(head, stale).status).toBe(1);
    expect(gate(head, head).status).toBe(0);
  });

  it("allows a hardware hold in a PR body and blocks it on every stack member at merge", () => {
    const head = "a".repeat(40);
    const held = valid.replace(
      "Implement: done",
      `State: ${JSON.stringify({ commit: head, hardware: "3", lane: { ok: false }, quality: { ...quality, head } })}`,
    );
    expect(check(held, "--head", head).status).toBe(0);
    for (const flag of ["--merge-member", "--merge-target"]) {
      expect(check(held, "--head", head, flag).status).toBe(1);
    }
  });

  it("requires integration on a routed feature merge target even when every task passed", () => {
    const head = "a".repeat(40);
    const candidate = (integration: string | null) =>
      valid.replace(
        "Implement: done",
        `State: ${JSON.stringify({ commit: head, quality: { ...quality, head, plan: "10000000-0000-4000-8000-000000000004", feature: 15, integration } })}`,
      );
    expect(check(candidate(null), "--head", head).status).toBe(0);
    expect(check(candidate(null), "--head", head, "--merge-target").status).toBe(1);
    expect(
      check(candidate("10000000-0000-4000-8000-000000000005"), "--head", head, "--merge-target")
        .status,
    ).toBe(0);
  });

  it("refuses incomplete assessment even with zero findings and allows a completed assessment", () => {
    const body = valid.replace("Assessment: complete", "Assessment: incomplete — budget exhausted");
    expect(check(body).status).toBe(1);
    expect(check(body, "--draft-ok").status).toBe(0);
    expect(check(valid).status).toBe(0);
    expect(check(valid.replace("Assessment: complete\n", ""), "--branch", "task/12").lines).toEqual(
      [expect.stringContaining("no `Assessment: complete` line")],
    );
  });

  it("accepts a body with the counts line, a tagged Rejected line and the footer, without a word", () => {
    expect(check(valid, "--branch", "task/12")).toEqual({ status: 0, lines: [] });
  });

  it("fails a body without the footer, or whose Review section does not start with the counts line", () => {
    const result = check(`## Review\n\nLooks good.\n`);

    expect(result.status).toBe(1);
    expect(result.lines).toEqual([
      expect.stringContaining(
        'warning: the `## Review` section has no "Rounds: <n>. Tokens: <n>M." line',
      ),
      expect.stringContaining('the last line is not "*Written by an agent.*"'),
      expect.stringContaining("does not start with the counts line"),
    ]);
  });

  it("fails on a Rejected line with no review tag, and on 'spec needs' outside a code block only", () => {
    const untagged = valid.replace("- claims: a claim", "- a claim");
    expect(check(untagged).lines).toEqual([
      expect.stringContaining("a Rejected line is not tagged"),
    ]);

    const fenced = valid.replace("Implement: done", "Implement: done\n```\nspec needs: x\n```");
    expect(check(fenced).status).toBe(0);

    const open = valid.replace("Implement: done", "Implement: done. Spec needs: a line.");
    expect(check(open).lines).toEqual([expect.stringContaining('the body says "spec needs"')]);
  });

  it("requires the Status and Assumptions sections on a <kind>/<n> branch, and on no other", () => {
    const bare = `## Review\n\n${COUNTS}\nRounds: 1. Tokens: 1.0M.\n\n${FOOTER}\n`;

    expect(check(bare, "--branch", "chore/x").status).toBe(0);
    expect(check(bare, "--branch", "bug/7").lines).toEqual([
      expect.stringContaining("no `Assessment: complete` line"),
      "pr-body: no `### Status` section",
      expect.stringContaining("no `## Assumptions` section"),
    ]);
  });

  it("fails prose over 200 words, not counting code blocks, checklist lines or the Status, Assumptions and Review sections", () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
    const counted = valid.replace("Closes #12", `Closes #12\n\n${words(201)}`);
    expect(check(counted)).toEqual({
      status: 1,
      lines: [expect.stringContaining("203 words outside the checklist")],
    });
    expect(check(counted, "--draft-ok").status).toBe(0);

    const uncounted = valid
      .replace("Implement: done", `Implement: done ${words(300)}`)
      .replace("- [x] a Done when line", `- [x] ${words(300)}`)
      .replace("Closes #12", "Closes #12\n\n```\n" + words(300) + "\n```");
    expect(check(uncounted).status).toBe(0);
    expect(check(uncounted).lines).toEqual([]);
  });

  it("fails a local path anywhere in the body, a code block included, naming its line and what to write instead", () => {
    const at = (line: string) => valid.replace("Closes #12", `Closes #12\n${line}`);
    const refused = [
      ["log `/var/folders/ab/c1/T/lane.log`", "lane.log"],
      ["```\n/Users/jane/work/simlock/src/a.ts:3\n```", "a.ts:3"],
      ["in C:\\Users\\Jane Doe\\out.txt", "out.txt"],
      ["see /tmp/review-9/findings.json", "findings.json"],
    ] as const;
    for (const [line, name] of refused) {
      const result = check(at(line));
      expect(result.status, line).toBe(1);
      expect(result.lines, line).toEqual([
        expect.stringMatching(
          /^pr-body: line [23] holds a local path, ending "(.+)": write it relative to the project directory \(`src\/a\.ts`\), or only its file name; in an example the user is a placeholder: `\/Users\/<user>\/\.\.\.`, `~\/\.\.\.` \(delivery rule 12\)$/,
        ),
      ]);
      expect(result.lines[0]).toContain(`ending "${name}"`);
    }

    const examples = [
      "`/Users/<user>/.simlock`, `/home/me/x`, `~/.simlock/config.json`, `C:\\Users\\you\\x`, `C:\\...`",
      "`pnpm openapi > /tmp/openapi.json`, the lock `/tmp/simlock-<uid>`, `/private/var/tmp/com.apple.x`, `/usr/bin/xcrun`",
      "https://example.com/home/jane/x and src/tmp/a.ts",
    ];
    expect(check(at(examples.join("\n")))).toEqual({ status: 0, lines: [] });
  });

  it("only warns on a local path in the Status of a PR opened before deliver-step.mjs kept it out, naming the command that cleans it", () => {
    const body = valid
      .replace("Implement: done", 'State: {"findings":"/tmp/review-9/findings.json"}')
      .replace("Closes #12", "No issue.");
    const pull = (created_at: string, text = body) =>
      fromGitHub({ body: text, created_at, head: { ref: "chore/x" } });

    expect(pull("2026-12-01T00:00:00Z")).toEqual({
      status: 0,
      lines: [
        expect.stringMatching(
          /^pr-body: warning: line 4 holds .*; `node \.agents\/scripts\/deliver-step\.mjs 7` from a checkout of main rewrites the Status without it$/,
        ),
      ],
    });
    expect(pull("2027-01-01T00:00:00Z").status).toBe(1);
    const prose = body.replace("No issue.", "Log /tmp/review-9/a.log.");
    expect(pull("2026-12-01T00:00:00Z", prose)).toMatchObject({
      status: 1,
      lines: [expect.stringContaining("line 4"), expect.stringContaining("line 1 holds")],
    });
  });

  it("reads a PR's body and branch from the repo-scoped REST pulls endpoint, a null body as empty", () => {
    const bare = `## Review\n\n${COUNTS}\nRounds: 1. Tokens: 1.0M.\n\n${FOOTER}\n`;
    expect(fromGitHub({ body: bare, head: { ref: "chore/x" } })).toEqual({ status: 0, lines: [] });

    expect(
      fromGitHub({ body: bare, head: { ref: "bug/7" } }, { comments: [], routes: LONE_ISSUE })
        .lines,
    ).toEqual([
      expect.stringContaining("no `Assessment: complete` line"),
      "pr-body: no `### Status` section",
      expect.stringContaining("no `## Assumptions` section"),
      expect.stringContaining("no comment headed `## Review ledger`"),
    ]);
    expect(fromGitHub({ body: null, head: { ref: "chore/x" } }).lines).toEqual([
      expect.stringContaining('the last line is not "*Written by an agent.*"'),
      expect.stringContaining("no `## Review` section"),
    ]);
  });

  it("requires the Review ledger comment on a delivery branch whose reviews ran, and only there", () => {
    const body = valid;
    const ledger = `## Review ledger\n\nRound 1: ${"a".repeat(40)}\n\`\`\`json\n{"findings": []}\n\`\`\``;
    const task = (b: string, comments?: string[]) =>
      fromGitHub(
        { body: b, head: { ref: "task/7" } },
        { ...(comments !== undefined && { comments }), routes: LONE_ISSUE },
      );
    expect(task(body, ["hi", ledger])).toEqual({ status: 0, lines: [] });
    expect(task(body, ["hi"]).lines).toEqual([
      "pr-body: no comment headed `## Review ledger` (REVIEW.md, Measurement)",
    ]);
    const skipped = body.replace(
      COUNTS,
      "Spec review: skipped. Code review: skipped. Claims review: skipped.",
    );
    expect(task(skipped).lines).toEqual([expect.stringContaining("Spec review is skipped")]);
    expect(fromGitHub({ body, head: { ref: "chore/x" } }).status).toBe(0);
  });

  it("fails an open finding, a malformed or repeated round, a round off the head, and two notes comments", () => {
    const { dir, head, older } = scratchRepo();
    const ledger = (rounds: string, findings = "[]") =>
      `## Review ledger\n\n${rounds}\n\`\`\`json\n{"findings": ${findings}}\n\`\`\``;
    const task = (...comments: string[]) =>
      fromGitHub(
        { body: valid, head: { ref: "task/7", sha: older } },
        { comments, routes: LONE_ISSUE, cwd: dir },
      );

    expect(task(ledger(`Round 1: ${older}\nRound fix-check: ${older}`))).toEqual({
      status: 0,
      lines: [],
    });
    expect(task(ledger(`Round 1: ${older}`, '[{"id":"R2","outcome":"open"}]')).lines).toEqual([
      expect.stringContaining("finding R2 is open"),
    ]);
    expect(task(ledger("Round 1: abc")).lines).toEqual([
      expect.stringContaining('is not "Round <1|2|fix-check>: <full sha>"'),
    ]);
    expect(task(ledger(`Round 2: ${older}\nRound 1: ${older}`)).lines).toEqual([
      expect.stringContaining("first round is not round 1"),
    ]);
    expect(task(ledger(`Round 1: ${older}\nRound 1: ${older}`)).lines).toEqual([
      expect.stringContaining("more than one round 1 or round 2"),
    ]);
    expect(task(ledger(`Round 1: ${head}`)).lines).toEqual([
      expect.stringContaining("is not an ancestor of the head"),
    ]);
    expect(task(ledger(`Round 1: ${"b".repeat(40)}`)).lines).toEqual([
      expect.stringContaining("its ancestry is unchecked"),
    ]);
    const notes = "## Review notes\n\n- spec: x\n\n*Written by an agent.*";
    expect(task(ledger(`Round 1: ${older}`), notes, notes).lines).toEqual([
      expect.stringContaining("more than one comment is headed `## Review notes`"),
    ]);
  });

  it("reads a fix-check's trigger, and warns over three checks and over three extensions", () => {
    const { dir, older } = scratchRepo();
    const task = (rounds: string) =>
      fromGitHub(
        { body: valid, head: { ref: "task/7", sha: older } },
        {
          comments: [`## Review ledger\n\n${rounds}\n\`\`\`json\n{"findings": []}\n\`\`\``],
          routes: LONE_ISSUE,
          cwd: dir,
        },
      );
    const capped = `Round 1: ${older}\nRound 2: ${older}\nRound fix-check: ${older} review`;

    expect(task(capped)).toEqual({ status: 0, lines: [] });
    expect(task(`Round 1: ${older}\nRound fix-check: ${older} review\nextension: 1`).lines).toEqual(
      [],
    );
    expect(task(`${capped}\nRound fix-check: ${older} review\nextension: 1`)).toEqual({
      status: 0,
      lines: ["pr-body: warning: the ledger has 4 checks: 1 1, 2 1, review 2"],
    });
    expect(
      task(`${capped}\nRound fix-check: ${older} ci\nRound fix-check: ${older}`).lines,
    ).toEqual(["pr-body: warning: the ledger has 5 checks: 1 1, 2 1, review 1, ci 1, fix-check 1"]);
    expect(task(`Round 1: ${older}\nRound fix-check: ${older} close-out\nextension: 3`)).toEqual({
      status: 0,
      lines: [],
    });
    expect(task(`Round 1: ${older}\nRound fix-check: ${older} external`).lines).toEqual([]);
    expect(task(`Round 1: ${older}\nextension: 4`)).toEqual({
      status: 0,
      lines: [expect.stringContaining("the ledger has 4 review fix-checks past the first")],
    });
    expect(task(`Round fix-check: ${older} lint`).lines).toEqual([
      expect.stringContaining("a fix-check's with its trigger"),
    ]);
    expect(task(`Round 1: ${older} ci`).lines).toEqual([
      expect.stringContaining('is not "Round <1|2|fix-check>: <full sha>"'),
    ]);
  });

  it("fails an Assumptions line that is not none or one Assumption line", () => {
    const body = (line: string) => valid.replace("\nnone\n", `\n${line}\n`);

    expect(
      check(body("- Assumption: the wording — today's text, the smallest change.")).status,
    ).toBe(0);
    expect(check(body("- I picked the shorter message")).lines).toEqual([
      expect.stringContaining('an Assumptions line is not "none"'),
    ]);
    expect(check(body("- Assumption: a bound with no choice")).status).toBe(1);
  });

  it("walks the issue's Done when lines as checklist lines, ticked once the PR is ready, matching a reworded line by its words", () => {
    const issue = {
      "issues/7": {
        body: "## Done when\n\n- `pnpm test:changed` passes with the Tests lines above.\n- The website build passes.\n\n## Out of scope\n\nx\n",
      },
      "issues/7/parent": null,
    };
    const body = (list: string) => valid.replace("- [x] a Done when line", list);
    const ledger1 = `## Review ledger\n\nRound 1: ${"a".repeat(40)}\n\`\`\`json\n{"findings": []}\n\`\`\``;
    const task = (list: string) =>
      fromGitHub(
        { body: body(list), head: { ref: "task/7" } },
        { comments: [ledger1], routes: issue },
      );

    expect(
      task(
        "- [x] pnpm test:changed passes with the Tests lines above — 9/9 green\n- [x] The website build passes.",
      ),
    ).toEqual({ status: 0, lines: [] });
    expect(
      task(
        "- [x] `pnpm test:changed` passes with the Tests lines above.\n- [ ] The website build passes.",
      ).lines,
    ).toEqual([expect.stringContaining('"The website build passes." is not ticked')]);
    expect(task("- [x] The website build passes.").lines).toEqual([
      expect.stringContaining(
        '#7\'s Done when line "`pnpm test:changed` passes with the Tests lines ab" is not a checklist line',
      ),
    ]);
    expect(
      task(
        "- [x] Website builds and passes — ran it\n- [x] With the `Tests` line above `pnpmTest:changed` passing:\n  9/9 green",
      ),
    ).toEqual({ status: 0, lines: [] });
    expect(task("- [x] The website build passes.\n- [x] pnpm ran, 9/9 green").lines).toEqual([
      expect.stringContaining("is not a checklist line"),
    ]);
  });

  it("walks the Done when lines past an indented line after an unindented or blank line, appending it to no checklist line", () => {
    const issue = {
      "issues/7": { body: "## Done when\n\n- The website build passes.\n" },
      "issues/7/parent": null,
    };
    const ledger1 = `## Review ledger\n\nRound 1: ${"a".repeat(40)}\n\`\`\`json\n{"findings": []}\n\`\`\``;
    const task = (list: string) =>
      fromGitHub(
        { body: valid.replace("- [x] a Done when line", list), head: { ref: "task/7" } },
        { comments: [ledger1], routes: issue },
      );
    const coderabbit = "## Summary by CodeRabbit\n\n* **Bug Fixes**\n  * Fixed a crash.";

    expect(task(`- [x] The website build passes.\n\n${coderabbit}`)).toEqual({
      status: 0,
      lines: [],
    });
    expect(task("- [x] The website\n\n  build passes.")).toEqual({
      status: 1,
      lines: [expect.stringContaining('"The website build passes." is not a checklist line')],
    });
  });

  it("walks the parent's Completion conditions on the PR that closes its last open sub-issue, counting the stack below", () => {
    const ledger1 = `## Review ledger\n\nRound 1: ${"a".repeat(40)}\n\`\`\`json\n{"findings": []}\n\`\`\``;
    const parent = {
      number: 9,
      body: "## Completion conditions\n\n- One requester holds an iOS and an Android lease.\n",
    };
    const routes = (subIssues: object[], stack: object[] | null) => ({
      "issues/7": { body: "" },
      "issues/7/parent": parent,
      "issues/9/sub_issues -f per_page=100": subIssues,
      "stacks?pull_request=7": stack,
      "pulls/5": { body: "Closes #6" },
    });
    const task = (r: object) =>
      fromGitHub(
        { body: valid, head: { ref: "task/7" } },
        { comments: [ledger1], routes: r as Record<string, unknown> },
      );
    const missing = [expect.stringContaining("#9's Completion conditions line")];
    const open6 = [
      { number: 6, state: "open" },
      { number: 7, state: "open" },
    ];
    const stack = [{ open: true, pull_requests: [{ number: 5 }, { number: 7 }] }];

    expect(task(routes([{ number: 7, state: "open" }], null)).lines).toEqual(missing);
    expect(task(routes(open6, stack)).lines).toEqual(missing);
    expect(task(routes(open6, null))).toEqual({ status: 0, lines: [] });
    expect(
      task(routes(open6, [{ open: true, pull_requests: [{ number: 7 }, { number: 5 }] }])),
    ).toEqual({ status: 0, lines: [] });
  });

  it("fails a skipped lens the diff's kind needs, and warns on a claims lens for an ADR-only diff", () => {
    const counts = (spec: string, code: string, claims: string) =>
      valid.replace(
        COUNTS,
        `Spec review: ${spec}. Code review: ${code}. Claims review: ${claims}.`,
      );
    const ran = "0 blocking, 0 fixed, 0 notes";

    expect(check(counts(ran, "skipped", ran), "--kind", "docs-only").status).toBe(0);
    expect(
      check(counts("skipped", "skipped", "skipped"), "--branch", "chore/lints", "--kind", "full")
        .status,
    ).toBe(0);
    for (const kind of ["full", "large", "tests-only"]) {
      expect(
        check(counts(ran, "skipped", ran), "--branch", "task/12", "--kind", kind).lines,
      ).toEqual([expect.stringContaining(`Code review is skipped on a ${kind} diff`)]);
    }
    expect(
      check(counts("skipped", ran, ran), "--branch", "task/12", "--kind", "full").lines,
    ).toEqual([expect.stringContaining("Spec review is skipped")]);
    expect(check(counts(ran, "skipped", ran), "--kind", "adr-only")).toEqual({
      status: 0,
      lines: [expect.stringContaining("warning: a Claims review ran on an adr-only diff")],
    });
  });

  it("holds a refactor to no Spec review, no test lost and no mutant alive, and to nothing more", () => {
    const ran = "0 blocking, 0 fixed, 0 notes";
    const refactor = (tests: string, mutation: string, spec = "skipped") =>
      valid
        .replace(COUNTS, `Spec review: ${spec}. Code review: ${ran}. Claims review: ${ran}.`)
        .replace("## Assumptions", `${tests}\n${mutation}\n\n## Assumptions`);
    const evidence = [
      "Tests: 141 before, 141 after.",
      "Mutation: 12 mutants on 3 changed ranges; 0 alive.",
    ] as const;
    const at = (body: string) => check(body, "--branch", "refactor/12", "--kind", "full");

    expect(at(refactor(...evidence))).toEqual({ status: 0, lines: [] });
    expect(at(refactor("Tests: 141 before, 142 after.", evidence[1])).status).toBe(0);
    expect(at(refactor(...evidence, ran)).lines).toEqual([
      "pr-body: a refactor gets no Spec review (delivery rule 18)",
    ]);
    expect(at(refactor("Tests: 141 before, 140 after.", evidence[1])).lines).toEqual([
      "pr-body: the refactor lost tests: 141 before, 140 after (delivery rule 18)",
    ]);
    expect(
      at(refactor(evidence[0], "Mutation: 12 mutants on 3 changed ranges; 1 alive.")).lines,
    ).toEqual(["pr-body: no `Mutation: ... 0 alive.` line on a refactor (delivery rule 18)"]);
    expect(at(refactor("", evidence[1])).lines).toEqual([
      "pr-body: no `Tests: <n> before, <m> after.` line on a refactor (delivery rule 18)",
    ]);
  });

  it("holds a routine's PR to its kind of change, reading the diff from git", () => {
    const repo = mkdtempSync(join(tmpdir(), "pr-body-git-"));
    const git = (...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    git("commit", "-qam", "change");
    const head = git("rev-parse", "HEAD");
    const routine = (branch: string) => {
      const file = join(repo, "body.md");
      writeFileSync(file, valid);
      try {
        execFileSync(
          process.execPath,
          [SCRIPT, "--body-file", file, "--branch", branch, "--base", base, "--head", head],
          {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, GITHUB_ACTIONS: "" },
          },
        );
        return [];
      } catch (error) {
        return (error as { stdout: string }).stdout.split("\n").filter((l) => l !== "");
      }
    };

    expect(routine("chore/garden-comments-2026-10-25")).toEqual([
      expect.stringContaining("this routine's PR must be comments-only, and its diff is full"),
      expect.stringContaining("Code review is skipped on a full diff"),
    ]);
    expect(routine("chore/audit-tests-2026-10-25")).toContainEqual(
      expect.stringContaining("must be tests-only"),
    );
  });

  it("holds a bug seen on a device or in tool output to a slow test, a recorded fixture or a No hardware test line", () => {
    const { repo, base, headWith } = seenOnRepo();
    const unit = ["src/drivers/ios/simctl-parse.ts", "src/drivers/ios/simctl-parse.test.ts"];
    const heads = {
      unit: headWith(unit),
      slow: headWith([...unit, "e2e/slow-ios-input.test.ts"]),
      fixture: headWith([...unit, "src/drivers/ios/fixtures/simctl-list-runtimes.json"]),
      recording: headWith([...unit, "src/drivers/recordings/emulator@36.1.9.0.json"]),
      appFixture: headWith([...unit, "e2e/fixtures/appduct/main.swift"]),
      deletedFixture: headWith(unit, ["src/drivers/ios/fixtures/old.json"]),
    };
    const reason = SEEN_BODY.replace(
      "Closes #12",
      "Closes #12\n\nNo hardware test: the lane has no iPad runtime.",
    );
    const run = (seen: string, head: string, text = SEEN_BODY) => {
      const file = join(repo, "body.md");
      writeFileSync(file, text);
      const argv = [SCRIPT, "--body-file", file, "--branch", "bug/12", "--seen-on", seen];
      try {
        execFileSync(process.execPath, [...argv, "--base", base, "--head", head], {
          cwd: repo,
          encoding: "utf8",
          env: { ...process.env, GITHUB_ACTIONS: "" },
        });
        return [];
      } catch (error) {
        return (error as { stdout: string }).stdout.split("\n").filter((l) => l !== "");
      }
    };

    expect(run("device", heads.unit)).toEqual([held("the bug was seen on device")]);
    expect(run("tool output", heads.unit)).toEqual([held("the bug was seen on tool output")]);
    expect(run("device", heads.appFixture)).toEqual([held("the bug was seen on device")]);
    expect(run("tool output", heads.deletedFixture)).toEqual([
      held("the bug was seen on tool output"),
    ]);
    expect(run("device", heads.slow)).toEqual([]);
    expect(run("tool output", heads.fixture)).toEqual([]);
    expect(run("tool output", heads.recording)).toEqual([]);
    expect(run("device", heads.unit, reason)).toEqual([]);
    expect(run("fakes", heads.unit)).toEqual([]);
  });

  it("reads Seen on from the last triage report of the branch's bug and of every other bug the PR closes", () => {
    const { repo, base, headWith } = seenOnRepo();
    const head = headWith(["src/drivers/ios/simctl-parse.ts"]);
    const ledger = `## Review ledger\n\nRound 1: ${head}\n\`\`\`json\n{"findings": []}\n\`\`\``;
    const report = (seen: string) => `## Reproduction\n\nSeen on: ${seen}\n\n## Root cause\n\nx`;
    const bundled = SEEN_BODY.replace("Closes #12", "Closes #12\nCloses #13");
    // why: the PR is #7 and its bugs #12 and #13, so a check reading the PR's own comments, or
    // only the branch's bug, reads the wrong thread.
    const pr = (bug12: string[], bug13: string[], own: string[] = [], shas = true) =>
      fromGitHub(
        {
          body: bundled,
          head: { ref: "bug/12", ...(shas && { sha: head }) },
          ...(shas && { base: { sha: base } }),
        },
        {
          cwd: repo,
          comments: [ledger, ...own],
          routes: {
            "issues/12": { body: "" },
            "issues/12/parent": null,
            "issues/12/comments -f per_page=100": bug12.map((body) => ({ body })),
            "issues/13/comments -f per_page=100": bug13.map((body) => ({ body })),
          },
        },
      );

    expect(pr([report("fakes"), report("device")], [report("fakes")])).toEqual({
      status: 1,
      lines: [held("#12 was seen on device")],
    });
    expect(pr([report("device"), report("fakes")], [report("fakes")])).toEqual({
      status: 0,
      lines: [],
    });
    expect(pr([report("fakes")], [report("tool output")])).toEqual({
      status: 1,
      lines: [held("#13 was seen on tool output")],
    });
    expect(pr([report("fakes")], [report("fakes")], [report("device")]).status).toBe(0);
    expect(pr(["Seen on: device"], []).status).toBe(0);
    expect(pr([report("device")], [], [], false)).toEqual({
      status: 0,
      lines: [
        "pr-body: warning: #12 was seen on device; the diff is unread, so its hardware test is unchecked",
      ],
    });
  });

  it("passes a PR Dependabot opened whatever its body, and holds anyone else's body on a dependabot/ branch", () => {
    const bump = {
      body: "Bumps x from 1.0.0 to 2.0.0.",
      head: { ref: "dependabot/npm_and_yarn/x-2.0.0" },
    };

    expect(fromGitHub({ ...bump, user: { login: "dependabot[bot]" } })).toEqual({
      status: 0,
      lines: [expect.stringContaining("Dependabot")],
    });
    expect(fromGitHub({ ...bump, user: { login: "someone" } }).lines).toEqual([
      expect.stringContaining('the last line is not "*Written by an agent.*"'),
      expect.stringContaining("no `## Review` section"),
    ]);
  });

  it("takes the repo from the origin remote when GH_REPO is unset", () => {
    const bare = `## Review\n\n${COUNTS}\nRounds: 1. Tokens: 1.0M.\n\n${FOOTER}\n`;
    const result = fromGitHub({ body: bare, head: { ref: "chore/x" } }, { origin: true });
    expect(result).toEqual({ status: 0, lines: [] });
  });

  it("with --draft-ok, reports every failure as a warning and exits 0", () => {
    const result = check(`## Review\n\nLooks good.\n`, "--draft-ok");

    expect(result.status).toBe(0);
    expect(result.lines).toHaveLength(3);
  });
});
