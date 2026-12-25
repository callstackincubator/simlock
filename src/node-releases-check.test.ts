import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";
import { removeDirectory } from "./test-support/remove-directory.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "node-releases-check.mjs");
// why: Node's own answers of 2026-12-25, cut to the newest posts and a few releases of each line.
const FIXTURES = join(REPO_ROOT, "src", "test-support", "fixtures", "node-releases");
const SOURCES = {
  posts: join(FIXTURES, "vulnerability.xml"),
  index: join(FIXTURES, "index.json"),
  schedule: join(FIXTURES, "schedule.json"),
};
const NOTHING = "The list of Node versions is up to date.\n";
const FOOTER = "*Written by an agent.*";
const JSON_PARSE_SLUG = "december-2026-json-parse-vulnerability";
const JSON_PARSE_POST = `- A post of 2026-12-17, \`Node.js 26.15.1 fixes a critical vulnerability in JSON.parse\`: https://nodejs.org/en/blog/vulnerability/${JSON_PARSE_SLUG}`;

interface List {
  readonly lookedAt: string;
  readonly postsRead: readonly string[];
  readonly fixedIn: Readonly<Record<string, string>>;
}
const CURRENT: List = {
  lookedAt: "2026-12-18",
  postsRead: [JSON_PARSE_SLUG],
  fixedIn: { "22": "22.24.0", "24": "24.24.0", "26": "26.15.1" },
};
const BEFORE_JSON_PARSE: List = {
  ...CURRENT,
  lookedAt: "2026-12-10",
  postsRead: ["december-2026-security-releases"],
  fixedIn: { ...CURRENT.fixedIn, "26": "26.15.0" },
};

interface Post {
  readonly body: string;
  readonly user: { readonly login: string };
}
interface Issue extends Post {
  readonly number: number;
  state: "open" | "closed";
  title: string;
  readonly label?: string;
  readonly comments: Post[];
}

// why: the fake keeps GitHub's side in a file, so a second run meets what the first one wrote.
const FAKE_GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const issues = JSON.parse(readFileSync(process.env.FAKE_ISSUES, "utf8"));
const after = (flag) => args[args.indexOf(flag) + 1];
const user = { login: "github-actions[bot]" };
const body = () => readFileSync(after("--body-file"), "utf8");
if (args[0] === "api") {
  const comments = /issues\\/(\\d+)\\/comments/.exec(args.at(-1));
  const found = comments ? issues.find((i) => i.number === Number(comments[1])).comments : issues.filter((i) => i.state === "open");
  process.stdout.write(JSON.stringify([[], found]));
} else {
  if (args[1] === "create") issues.push({ number: issues.length + 1, state: "open", title: after("--title"), label: after("--label"), body: body(), user, comments: [] });
  else issues.find((i) => i.number === Number(args[2])).comments.push({ body: body(), user });
  writeFileSync(process.env.FAKE_ISSUES, JSON.stringify(issues));
}
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "node-releases-check-"));
  onTestFinished(() => removeDirectory(dir));
  const store = join(dir, "issues.json");
  const listFile = join(dir, "list.json");
  writeFakeCommand(dir, "gh", FAKE_GH);
  writeFileSync(store, "[]");
  const env = {
    ...process.env,
    ...fakeCommandEnv(dir),
    FAKE_ISSUES: store,
    GITHUB_REPOSITORY: "owner/repo",
    RUN_URL: "https://github.com/owner/repo/actions/runs/7",
  };
  return {
    file(name: string, text: string) {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    },
    issues: () => JSON.parse(readFileSync(store, "utf8")) as Issue[],
    issueAt(index: number): Issue {
      const issue = (JSON.parse(readFileSync(store, "utf8")) as Issue[])[index];
      if (issue === undefined) throw new Error(`no issue at ${String(index)}`);
      return issue;
    },
    setIssues: (issues: readonly Issue[]) => writeFileSync(store, JSON.stringify(issues)),
    run(
      list: List,
      { report = true, sources = {}, today = "2026-12-21" }: RunOptions = {},
    ): Promise<{ status: number; stdout: string; stderr: string }> {
      writeFileSync(listFile, JSON.stringify(list));
      const files = Object.entries({ ...SOURCES, ...sources }).flatMap(([key, value]) => [
        `--${key}`,
        value,
      ]);
      const args = [SCRIPT, "--list", listFile, "--today", today, ...files];
      return new Promise((resolve) => {
        execFile(
          process.execPath,
          report ? [...args, "--report"] : args,
          { env },
          (error, stdout, stderr) =>
            resolve({ status: error === null ? 0 : Number(error.code), stdout, stderr }),
        );
      });
    },
  };
}

interface RunOptions {
  readonly report?: boolean;
  readonly sources?: Partial<Record<keyof typeof SOURCES, string>>;
  readonly today?: string;
}

const LONG_TITLE = `${"x".repeat(199)}😀😀`;

describe("the weekly look at Node's releases (scripts/node-releases-check.mjs)", () => {
  it("finds a post since the list's date, a security release above the list and an ended line in Node's own sources, and nothing once the list and its date are updated", async () => {
    const { run } = setup();
    const without24 = { "22": "22.24.0", "26": "26.15.1" };
    const without22 = { "24": "24.24.0", "26": "26.15.1" };
    const rows: readonly { list: List; today?: string; found: readonly string[]; updated: List }[] =
      [
        { list: BEFORE_JSON_PARSE, found: [JSON_PARSE_POST], updated: CURRENT },
        {
          // why: the post came out later on the day somebody looked, and they then list it.
          list: { ...BEFORE_JSON_PARSE, lookedAt: "2026-12-17" },
          found: [JSON_PARSE_POST],
          updated: { ...CURRENT, lookedAt: "2026-12-17" },
        },
        {
          // why: Node dated the post the day before it came out, and somebody looked in between.
          list: { ...BEFORE_JSON_PARSE, lookedAt: "2026-12-18" },
          found: [JSON_PARSE_POST],
          updated: CURRENT,
        },
        {
          list: { ...CURRENT, fixedIn: { ...CURRENT.fixedIn, "22": "22.23.5" } },
          found: ["- Node 22.24.0 is a security release of 2026-12-07, and the list has 22.23.5."],
          updated: CURRENT,
        },
        {
          list: { ...CURRENT, fixedIn: without24 },
          found: [
            "- Node 24.24.0 is a security release of 2026-12-07, and the list has no line 24.",
          ],
          updated: CURRENT,
        },
        { list: CURRENT, today: "2027-04-30", found: [], updated: CURRENT },
        {
          list: CURRENT,
          today: "2027-05-03",
          found: ["- Node 22 is in the list, and its support ended on 2027-04-30."],
          updated: { ...CURRENT, lookedAt: "2027-05-03", fixedIn: without22 },
        },
      ];
    for (const { list, today = "2026-12-21", found, updated } of rows) {
      const before = await run(list, { report: false, today });
      expect(before.stdout).toBe(found.length === 0 ? NOTHING : `${found.join("\n")}\n`);
      expect(before.status, before.stderr).toBe(0);
      const after = await run(updated, { report: false, today });
      expect(after, JSON.stringify(updated)).toEqual({ status: 0, stdout: NOTHING, stderr: "" });
    }
  });

  it("opens one request:new issue, leaves it alone while it says everything, adds what is new as one comment, and opens another only once that one is closed", async () => {
    const { issueAt, issues, run, setIssues } = setup();
    const marker = "<!-- node-releases-check -->";
    // why: anybody can write the marker, and an outsider's issue must not keep the check quiet.
    const outsider: Issue = {
      body: marker,
      comments: [],
      number: 1,
      state: "open",
      title: "x",
      user: { login: "somebody" },
    };
    setIssues([outsider]);

    expect((await run(CURRENT)).status).toBe(0);
    expect(issues()).toHaveLength(1);

    expect((await run(BEFORE_JSON_PARSE)).status).toBe(0);
    expect(issues()).toHaveLength(2);
    const opened = issueAt(1);
    expect(opened).toMatchObject({ label: "request:new", state: "open" });
    expect(opened.body).toContain(marker);
    expect(opened.body).toContain(JSON_PARSE_POST);
    expect(opened.body).toContain("https://github.com/owner/repo/actions/runs/7");
    expect(opened.body.trimEnd().split("\n").at(-1)).toBe(FOOTER);

    // why: a person may rename the issue, which must not lose it.
    setIssues(issues().map((issue) => ({ ...issue, title: "Renamed" })));
    await run(BEFORE_JSON_PARSE, { today: "2026-12-28" });
    expect(issues()).toHaveLength(2);
    expect(issueAt(1).comments).toEqual([]);

    for (const today of ["2027-05-03", "2027-05-10"]) {
      await run(BEFORE_JSON_PARSE, { today });
      expect(issues()).toHaveLength(2);
      expect(issueAt(1).comments, today).toHaveLength(1);
    }
    const added = issueAt(1)
      .comments.map(({ body }) => body)
      .join("");
    expect(added).toContain("- Node 22 is in the list, and its support ended");
    expect(added).not.toContain(JSON_PARSE_SLUG);
    expect(added.trimEnd().split("\n").at(-1)).toBe(FOOTER);

    setIssues(issues().map((issue) => ({ ...issue, state: "closed" as const })));
    await run(BEFORE_JSON_PARSE);
    expect(issues()).toHaveLength(3);
  });

  it("a source that does not answer or has another shape fails the run and is named in the one issue, beside what the other sources say", async () => {
    // why: the body is the genuine one, so only the status says that the source is down.
    const server = createServer(({ url }, response) =>
      response.writeHead(503).end(readFileSync(SOURCES[url?.slice(1) as keyof typeof SOURCES])),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const { file, issueAt, issues, run } = setup();
    const down = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    const page = file("page.html", "<!doctype html><title>Moved</title>");
    const posts = readFileSync(SOURCES.posts, "utf8");
    const index = readFileSync(SOURCES.index, "utf8");
    const rows = [
      ["posts", down, "Node's vulnerability posts"],
      ["posts", page, "Node's vulnerability posts"],
      [
        "posts",
        file("dates.xml", posts.replaceAll("pubDate", "date")),
        "Node's vulnerability posts",
      ],
      ["index", down, "Node's release index"],
      ["index", page, "Node's release index"],
      [
        "index",
        file("index.json", index.replaceAll('"security"', '"fix"')),
        "Node's release index",
      ],
      ["schedule", down, "Node's release schedule"],
      ["schedule", file("schedule.json", "{}"), "Node's release schedule"],
    ] as const;
    // why: each source that still reads has one thing to say, and the failure must hide neither.
    const list: List = {
      ...BEFORE_JSON_PARSE,
      fixedIn: { ...BEFORE_JSON_PARSE.fixedIn, "22": "22.23.5" },
    };
    for (const [key, source, name] of rows) {
      const from = source === down ? `${down}${key}` : source;
      const { status, stderr, stdout } = await run(list, { sources: { [key]: from } });
      expect(status, source).toBe(1);
      expect(stderr, source).toContain(name);
      expect(stdout, source).toContain(`- Could not read ${name}`);
      expect(stdout.includes(JSON_PARSE_POST), source).toBe(key !== "posts");
      expect(stdout.includes("- Node 22.24.0 is a security release"), source).toBe(key !== "index");
      expect(issues()).toHaveLength(1);
      const issue = issueAt(0);
      const said = [issue, ...issue.comments].map(({ body }) => body).join("\n");
      expect(said.split(`- Could not read ${name}`), source).toHaveLength(2);
    }
  });

  it("a post's title reaches the issue and the log as inert code, and a post elsewhere than Node's blog is an unreadable source", async () => {
    const { file, issueAt, run } = setup();
    const posts = readFileSync(SOURCES.posts, "utf8");
    const real = "Node.js 26.15.1 fixes a critical vulnerability in JSON.parse";
    const title = "x` @everyone $(id) <!-- [a](https://evil.example)\n::error::pwned";
    expect(posts).toContain(real);

    const hostile = file(
      "hostile.xml",
      posts.replace(real, () => title),
    );
    const { status, stdout } = await run(BEFORE_JSON_PARSE, { sources: { posts: hostile } });
    expect(status).toBe(0);
    const inert = `- A post of 2026-12-17, \`x @everyone $(id) <!-- [a](https://evil.example) ::error::pwned\`: https://nodejs.org/`;
    expect(stdout).toContain(inert);
    expect(stdout).not.toMatch(/^\s*::/m);
    expect(issueAt(0).body).toContain(inert);

    const elsewhere = file(
      "elsewhere.xml",
      posts.replace("https://nodejs.org/en/blog/vulnerability/", "https://evil.example/"),
    );
    const refused = await run(BEFORE_JSON_PARSE, { sources: { posts: elsewhere } });
    expect(refused.status).toBe(1);
    expect(refused.stdout).not.toContain("evil.example");
  });

  it("cuts a long title between characters, so it is not taken for new the next week", async () => {
    const { file, issueAt, run } = setup();
    const posts = readFileSync(SOURCES.posts, "utf8");
    const real = "Node.js 26.15.1 fixes a critical vulnerability in JSON.parse";
    const long = file("long.xml", posts.replace(real, LONG_TITLE));

    await run(BEFORE_JSON_PARSE, { sources: { posts: long } });
    await run(BEFORE_JSON_PARSE, { sources: { posts: long } });

    expect(issueAt(0).body).toContain(`${"x".repeat(199)}😀\``);
    expect(issueAt(0).comments).toEqual([]);
  });

  it("refuses a list whose date is in the future or whose version is of another line, instead of finding nothing", async () => {
    const { run } = setup();
    expect((await run(CURRENT, { report: false })).stdout).toBe(NOTHING);
    for (const [list, reason] of [
      [{ ...CURRENT, lookedAt: "2027-12-18" }, "lookedAt is in the future"],
      [{ ...CURRENT, fixedIn: { "22": "24.24.0" } }, "24.24.0 is no version of line 22"],
    ] as const) {
      const { status, stderr } = await run(list, { report: false });
      expect(status).toBe(1);
      expect(stderr).toContain(reason);
    }
  });
});
