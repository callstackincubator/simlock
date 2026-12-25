#!/usr/bin/env node
// `node scripts/node-releases-check.mjs [--report] [--today <YYYY-MM-DD>] [--list <file>] [--posts <url|file>]
// [--index <url|file>] [--schedule <url|file>]`: says when src/dispatch/node-releases.json, the list of
// Node versions `simlock doctor` judges a daemon's Node by, is older than what Node has published. A
// person keeps that list: `fixedIn` holds each supported line's first version with every security fix,
// `lookedAt` the UTC day somebody last compared it with Node's own pages, and `postsRead` the last part
// of the URL of each post dated that day or up to two days before it which they had read. It finds:
//
//   a new post           in Node's vulnerability feed, dated two days before `lookedAt` or later, and not
//                        in `postsRead`: Node publishes some posts a day after their date. The posts
//                        count because the index does not mark every one: it has 26.15.1 as an
//                        ordinary release.
//   a security release   in the release index, of a line Node supports and above that line in the list
//   an ended line        a line in the list whose support, by the release schedule, is over
//   an unreadable source one that does not answer or has another shape than the one read here
//
// It prints one line for each. With --report (the "Node releases" workflow, which sets
// GITHUB_REPOSITORY, RUN_URL and gh's token) it also opens an issue, or while one it opened is open
// adds what is new to that one as a comment. It exits 1 when a source could not be read, or when
// gh or the list fails.
//
// What it fetches is data. A version, a date and a post's URL must match a pattern, a title is printed as
// code with its backticks removed, and all of it reaches gh in a file.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = {
  posts: {
    name: "Node's vulnerability posts",
    url: "https://nodejs.org/en/feed/vulnerability.xml",
    parse: parsePosts,
  },
  index: {
    name: "Node's release index",
    url: "https://nodejs.org/dist/index.json",
    parse: parseIndex,
  },
  schedule: {
    name: "Node's release schedule",
    url: "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
    parse: parseSchedule,
  },
};
const FETCH_TIMEOUT_MS = 30_000;
const TITLE_SHOWN_MAX = 200;
const LATE_POST_MS = 2 * 24 * 60 * 60_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^(\d+)\.\d+\.\d+$/;
const INDEX_VERSION = /^v\d+\.\d+\.\d+(-[\w.]+)?$/;
const POST_URL = /^https:\/\/nodejs\.org\/en\/blog\/vulnerability\/([\w.-]+)$/;

const ISSUE_TITLE = "Look at the list of Node versions with security fixes";
const LABEL = "request:new";
// why: a person may edit the title, so the open issue is found by this line and by its author:
// anybody can write the line, and an outsider's issue that holds it must not silence the check.
const MARKER = "<!-- node-releases-check -->";
const AUTHOR = "github-actions[bot]";
const FOOTER = "*Written by an agent.*";

function option(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

function demand(holds, what) {
  if (!holds) throw new Error(what);
}

const isDate = (value) => typeof value === "string" && DATE.test(value);
const oneLine = (text) => text.replace(/\s+/g, " ").trim();

function readList(path, today) {
  const list = JSON.parse(readFileSync(path, "utf8"));
  demand(isDate(list.lookedAt), `${path}: lookedAt is no YYYY-MM-DD date`);
  demand(list.lookedAt <= today, `${path}: lookedAt is in the future`);
  demand(Array.isArray(list.postsRead), `${path}: postsRead is no array`);
  const lines = Object.entries(list.fixedIn);
  demand(lines.length > 0, `${path}: fixedIn names no line`);
  for (const [line, version] of lines) {
    demand(
      VERSION.exec(version)?.[1] === line,
      `${path}: ${version} is no version of line ${line}`,
    );
  }
  return list;
}

function parsePosts(text) {
  const items = text.match(/<item[\s>][\s\S]*?<\/item>/g) ?? [];
  demand(items.length > 0, "the feed has no item");
  return items.map((item) => {
    const slug = POST_URL.exec(field(item, "link"))?.[1];
    demand(slug !== undefined, "a post has no URL under /en/blog/vulnerability/");
    const published = new Date(field(item, "pubDate"));
    demand(!Number.isNaN(published.getTime()), "a post has no date");
    return { slug, date: published.toISOString().slice(0, 10), title: field(item, "title") };
  });
}

function field(item, tag) {
  const match = new RegExp(
    `<${tag}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`,
  ).exec(item);
  demand(match !== null && match[1].trim() !== "", `a post has no ${tag}`);
  return match[1].trim();
}

function parseIndex(text) {
  const releases = JSON.parse(text);
  demand(Array.isArray(releases) && releases.length > 0, "the index is no list of releases");
  for (const release of releases) {
    demand(INDEX_VERSION.test(release?.version), "a release has no version");
    demand(isDate(release.date), "a release has no date");
    demand(
      typeof release.security === "boolean",
      "a release does not say whether it is a security one",
    );
  }
  return releases.map(({ version, date, security }) => ({
    version: version.slice(1),
    date,
    security,
  }));
}

function parseSchedule(text, list) {
  const lines = new Map(
    Object.entries(JSON.parse(text)).map(([name, line]) => {
      demand(isDate(line?.start) && isDate(line.end), "a line has no start or end date");
      return [name.replace(/^v/, ""), { start: line.start, end: line.end }];
    }),
  );
  for (const line of Object.keys(list.fixedIn)) {
    demand(lines.has(line), `the schedule has no line ${line}`);
  }
  return lines;
}

async function readText(source) {
  if (!/^https?:/.test(source)) return readFileSync(source, "utf8");
  const answer = await fetch(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  demand(answer.ok, `it answered ${answer.status}`);
  return answer.text();
}

/** why: one source that fails must not hide what the others say, so its failure is one more finding. */
async function readSource(key, list) {
  const { name, url, parse } = SOURCES[key];
  try {
    return { value: parse(await readText(option(`--${key}`) ?? url), list) };
  } catch (error) {
    // why: the reason can hold fetched text; on one line it cannot start a workflow command.
    console.error(
      `${name}: ${oneLine(String(error?.message))} ${oneLine(String(error?.cause ?? ""))}`,
    );
    return {
      failure: `Could not read ${name}, or it has a new shape: ${url}. The log of the run says why.`,
    };
  }
}

function newPosts(posts, list) {
  const from = new Date(Date.parse(list.lookedAt) - LATE_POST_MS).toISOString().slice(0, 10);
  return posts
    .filter(({ date, slug }) => date >= from && !list.postsRead.includes(slug))
    .map(
      ({ date, slug, title }) =>
        `A post of ${date}, ${asCode(title)}: https://nodejs.org/en/blog/vulnerability/${slug}`,
    );
}

/** why: nothing inside a code span is a mention, a link, an issue reference or HTML, and only a backtick ends one. */
function asCode(text) {
  // why: cut between characters, since half of one is written as another and would look new each week.
  const shown = [...oneLine(text.replaceAll("`", ""))].slice(0, TITLE_SHOWN_MAX).join("");
  return `\`${shown}\``;
}

function isNewer(candidate, listed) {
  const [left, right] = [candidate, listed].map((version) => version.split(".").map(Number));
  const at = left.findIndex((part, index) => part !== right[index]);
  return at !== -1 && left[at] > right[at];
}

function newSecurityReleases(index, supported, list) {
  return supported.flatMap((line) => {
    const listed = list.fixedIn[line];
    const [newest] = index
      .filter(({ security, version }) => security && VERSION.exec(version)?.[1] === line)
      .sort((left, right) => (isNewer(left.version, right.version) ? -1 : 1));
    if (newest === undefined || !isNewer(newest.version, listed ?? "0.0.0")) return [];
    const than = listed === undefined ? `the list has no line ${line}` : `the list has ${listed}`;
    return [`Node ${newest.version} is a security release of ${newest.date}, and ${than}.`];
  });
}

function endedLines(schedule, today, list) {
  return Object.keys(list.fixedIn)
    .filter((line) => schedule.get(line).end < today)
    .map(
      (line) => `Node ${line} is in the list, and its support ended on ${schedule.get(line).end}.`,
    );
}

/** why: without the schedule the listed lines are the ones to look at, so a security release still shows. */
function supportedLines(schedule, today, list) {
  if (schedule === undefined) return Object.keys(list.fixedIn);
  return [...schedule]
    .filter(([, { start, end }]) => start <= today && today <= end)
    .map(([line]) => line);
}

async function check(list, today) {
  const [posts, index, schedule] = await Promise.all(
    ["posts", "index", "schedule"].map((key) => readSource(key, list)),
  );
  const supported = supportedLines(schedule.value, today, list);
  const failures = [posts, index, schedule].flatMap(({ failure }) => failure ?? []);
  return {
    failed: failures.length > 0,
    lines: [
      ...newPosts(posts.value ?? [], list),
      ...newSecurityReleases(index.value ?? [], supported, list),
      ...(schedule.value === undefined ? [] : endedLines(schedule.value, today, list)),
      ...failures,
    ],
  };
}

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const ghList = (path) => JSON.parse(gh("api", "--paginate", "--slurp", path)).flat();
const isOurs = ({ user }) => user?.login === AUTHOR;

function withBodyFile(body, use) {
  const dir = mkdtempSync(join(tmpdir(), "node-releases-"));
  try {
    const file = join(dir, "body.md");
    writeFileSync(file, body);
    use(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const bullets = (lines) => lines.map((line) => `- ${line}`).join("\n");
const ending = () => `Found by this run: ${process.env.RUN_URL}\n\n${FOOTER}\n`;

function issueBody(lines, list) {
  return `${MARKER}
\`simlock doctor\` warns when a daemon's Node lacks security fixes. It judges by \`src/dispatch/node-releases.json\`, which somebody last looked at on ${list.lookedAt}. Since then:

${bullets(lines)}

To settle this, in one change:

1. In \`fixedIn\`, set each line Node supports to its first version with every fix. Read each post: the release index does not mark every fix. Remove a line whose support ended.
2. Set \`lookedAt\` to today (UTC), and \`postsRead\` to the last part of the URL of each post dated today or in the two days before that you read, or to \`[]\`.
3. Give the table in \`src/dispatch/security-findings.test.ts\` the same versions, and move the rows just below and above them and the nightly ones along.
4. If a source could not be read, fix \`scripts/node-releases-check.mjs\`.

While this issue is open, the weekly check adds what is new here as a comment.

${ending()}`;
}

function report(lines, list) {
  const repo = process.env.GITHUB_REPOSITORY;
  const open = ghList(`repos/${repo}/issues?state=open&per_page=100`).find(
    (issue) => isOurs(issue) && issue.body?.includes(MARKER),
  );
  if (open === undefined) {
    withBodyFile(issueBody(lines, list), (file) =>
      gh(
        "issue",
        "create",
        "--repo",
        repo,
        "--title",
        ISSUE_TITLE,
        "--label",
        LABEL,
        "--body-file",
        file,
      ),
    );
    return;
  }
  const comments = ghList(`repos/${repo}/issues/${open.number}/comments?per_page=100`);
  const said = [open, ...comments.filter(isOurs)].map(({ body }) => body).join("\n");
  const unsaid = lines.filter((line) => !said.includes(line));
  if (unsaid.length === 0) return;
  withBodyFile(`Also:\n\n${bullets(unsaid)}\n\n${ending()}`, (file) =>
    gh("issue", "comment", String(open.number), "--repo", repo, "--body-file", file),
  );
}

const today = option("--today") ?? new Date().toISOString().slice(0, 10);
const list = readList(
  option("--list") ?? join(REPO_ROOT, "src", "dispatch", "node-releases.json"),
  today,
);
const { failed, lines } = await check(list, today);
console.log(lines.length === 0 ? "The list of Node versions is up to date." : bullets(lines));
if (lines.length > 0 && process.argv.includes("--report")) report(lines, list);
if (failed) process.exitCode = 1;
