#!/usr/bin/env node
// An Ask is the one form in which work waits on the maintainer: a comment headed `## Ask` on the
// issue or PR, and the label `needs-owner`. It is written for a reader who has seen nothing of
// the work, so the hourly message is built from Asks alone and nobody opens GitHub to answer.
//
//   node .agents/scripts/ask.mjs lint --file <ask.md>
//   node .agents/scripts/ask.mjs post <n> --file <ask.md>
//   node .agents/scripts/ask.mjs list [--max <k>] [--save] [--state <file>]
//   node .agents/scripts/ask.mjs missing [--max <k>] < <what inbox.mjs printed>
//   node .agents/scripts/ask.mjs answer <ref> <letter>|go [--note <words>] [--state <file>]
//   node .agents/scripts/ask.mjs counts [--days <d>]
//
// The comment, in this order (docs/internal/templates/ask.md):
//
//   ## Ask
//   **What happened:** at most WHAT_WORDS words
//   **Question:** one question
//   - **A** — <the choice>. Effect: <what happens next>. Undo: <how, or that it cannot be>. → <then>
//   - **B** — ...                                   two to four options, lettered in order
//   **Recommended:** <letter> — <why>
//   **If you say nothing:** <what waits, and what goes on without it>
//
// <then> is what the answer starts: `continue` (a thread takes the work up again with the
// answer), `close` (the issue or PR is closed), `wait` (nothing; asked again after SNOOZE_DAYS),
// or `adopt <commit>` (an outside PR's commit is safe to run agents on: adopt-pr.mjs).
//
// `lint` prints `ask: ok`, or one `B <what is wrong>` line each and exits 1. `post` lints, then
// posts the comment and adds the label; it refuses while the item has an Ask nobody answered.
//
// `list` prints the message: `Asks: <n> open, <k> shown, <m> new.`, then the oldest <k> (default
// 5), numbered, each with its title, its age and the Ask's own words, and how to reply. An Ask
// is open while no `## Answer` comment follows it. `--save` records the numbering and which
// Asks were shown (default `asks-state.json` in the clone's git directory), and `new` counts
// the ones the last `--save` had not shown.
//
// `missing` reads the inbox and prints `write: #<a> #<b>` (or `write: none`): the oldest <k>
// (default 3) items that wait on the maintainer and have no open Ask. Those are every line
// under `decide`, `prs`, `sort` and `stalled`, and a `request:new` under `session`. One whose
// newest answer was `wait` under SNOOZE_DAYS ago, or anything else under a day ago, is left
// out: the first is snoozed, the second is being taken up.
//
// `answer` records the maintainer's choice: <ref> is a number of the last saved list, or
// `#<n>`. It posts `## Answer` with the option's text and the note, ending with the line
// `body-rules.mjs` keeps for an answer and not the agent footer, removes the label, closes
// the item when the option says `close`, and prints `then: <then> #<n>`. `go` in place of the
// letter takes the option the Ask recommends, and `answer all go` does so for every Ask of the
// last saved list.
//
// `counts` says how the Asks of the last <d> days (default 7) went, for judging whether they
// are worth the maintainer's time: `Asks, last <d> days: <n> asked, <a> answered (<r> as
// recommended), <o> open. Median <h> h to an answer.` (the median only when one was answered), then `Answers started: continue <c>,
// close <x>, wait <w>, adopt <p>.` Few answers as recommended means the recommendations are
// poor; many `wait` means things are asked that need no decision yet.
//
// `--world <file>` reads `{ now, items: [{ number, title, pr, author, createdAt, comments:
// [{ id, body, createdAt }] }] }` instead of GitHub and prints each write as `would: ...`.
// The repo is GH_REPO, else the origin remote's owner/name. Exit 2 on a usage error.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { RELAYED } from "./body-rules.mjs";
import { repository } from "./cli-args.mjs";

const LABEL = "needs-owner";
const WHAT_WORDS = 100;
const ASK_WORDS = 260;
const SNOOZE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIELDS = ["What happened", "Question", "Recommended", "If you say nothing"];
const THEN = /^(continue|close|wait|adopt [0-9a-f]{40})$/;
const ASK = /^## Ask\b/;
const ANSWER = /^## Answer\b/;
const FOOTER = "_Written by an agent._";
const SECTIONS = new Set(["decide", "prs", "sort", "stalled"]);

const words = (text) => text.split(/\s+/).filter(Boolean).length;

// why: a field or an option may wrap; `into` is where a line that starts nothing new belongs.
function take(ask, line, into) {
  const field = /^\*\*([^*]+):\*\*\s*(.*)$/.exec(line);
  if (field !== null && FIELDS.includes(field[1])) {
    if (field[1] in ask.fields) ask.repeated.push(field[1]);
    ask.fields[field[1]] = field[2];
    return (text) => (ask.fields[field[1]] = `${ask.fields[field[1]]} ${text}`.trim());
  }
  const option = /^- \*\*([A-Z])\*\* — (.*)$/.exec(line);
  if (option !== null) {
    const entry = { letter: option[1], text: option[2] };
    ask.options.push(entry);
    return (text) => (entry.text += ` ${text}`);
  }
  const text = line.trim();
  if (text === "" || text === FOOTER) return null;
  into?.(text);
  return into;
}

function parseAsk(body) {
  const lines = body.replaceAll("\r", "").split("\n");
  const ask = { heading: ASK.test(lines[0] ?? ""), fields: {}, options: [], repeated: [] };
  let into = null;
  for (const line of lines.slice(1)) into = take(ask, line, into);
  for (const option of ask.options) {
    const then = /^(.*?)\s*→\s*(.+)$/.exec(option.text);
    option.choice = (then?.[1] ?? option.text).trim();
    option.starts = then?.[2].trim() ?? null;
  }
  return ask;
}

const fieldText = (ask, name) => (ask.fields[name] ?? "").trim();

function fieldProblems(ask) {
  const found = FIELDS.filter((name) => fieldText(ask, name) === "").map(
    (name) => `**${name}:** is missing or empty`,
  );
  found.push(...ask.repeated.map((name) => `**${name}:** is there twice`));
  const what = words(fieldText(ask, "What happened"));
  if (what > WHAT_WORDS) found.push(`What happened is ${what} words; at most ${WHAT_WORDS}`);
  const question = fieldText(ask, "Question");
  const one = question.endsWith("?") && question.split("?").length === 2;
  if (question !== "" && !one) found.push("Question is one question and ends with `?`");
  return found;
}

function optionProblems(ask) {
  const found = [];
  const letters = ask.options.map((o) => o.letter).join("");
  if (letters.length < 2 || !"ABCD".startsWith(letters)) {
    found.push(`two to four options, lettered A, B, C, D in order; found "${letters}"`);
  }
  for (const option of ask.options) {
    const missing = ["Effect:", "Undo:"].filter((part) => !option.choice.includes(part));
    found.push(...missing.map((part) => `option ${option.letter} has no ${part}`));
    if (!THEN.test(option.starts ?? "")) {
      found.push(
        `option ${option.letter} ends with → continue, → close, → wait or → adopt <full commit>`,
      );
    }
  }
  return found;
}

function recommendedProblems(ask) {
  const said = fieldText(ask, "Recommended");
  if (said === "") return [];
  const pick = /^([A-Z])\b/.exec(said)?.[1];
  if (pick === undefined) return ["Recommended starts with an option's letter"];
  const known = ask.options.some((o) => o.letter === pick);
  return known ? [] : [`Recommended names ${pick}, which is no option`];
}

function problems(body) {
  const ask = parseAsk(body);
  const found = ask.heading ? [] : ["the first line is `## Ask`"];
  found.push(...fieldProblems(ask), ...optionProblems(ask), ...recommendedProblems(ask));
  const total = words(body);
  if (total > ASK_WORDS) found.push(`the Ask is ${total} words; at most ${ASK_WORDS}`);
  return found;
}

// why: an Ask is open until an `## Answer` follows it; a newer Ask replaces an older open one.
function standing(comments) {
  let ask = null;
  let answer = null;
  for (const comment of comments) {
    if (ASK.test(comment.body ?? "")) {
      ask = comment;
      answer = null;
    } else if (ANSWER.test(comment.body ?? "") && ask !== null) {
      answer = comment;
    }
  }
  return { ask, answer, open: ask !== null && answer === null };
}

function message(items, now, max, seen) {
  const open = items
    .map((item) => ({ item, ...standing(item.comments) }))
    .filter((s) => s.open)
    .sort(
      (a, b) => a.ask.createdAt.localeCompare(b.ask.createdAt) || a.item.number - b.item.number,
    );
  const shown = open.slice(0, max);
  const fresh = shown.filter((s) => !seen.includes(s.ask.id)).length;
  const lines = [`Asks: ${open.length} open, ${shown.length} shown, ${fresh} new.`];
  shown.forEach((s, index) => lines.push("", ...entry(s, index + 1, now, seen)));
  if (shown.length > 0) {
    lines.push(
      "",
      "Reply with a number and a letter for each you decide, such as `1A 2B`. Words after one " +
        "go to the agent with it: `2B but keep the flag`.",
    );
  }
  return {
    text: lines.join("\n"),
    shown: shown.map((s) => ({ number: s.item.number, ask: s.ask.id })),
  };
}

function entry({ item, ask }, index, now, seen) {
  const parsed = parseAsk(ask.body);
  const days = Math.floor((new Date(now) - new Date(ask.createdAt)) / DAY_MS);
  const by = item.pr ? `PR by @${item.author}` : "issue";
  const fresh = seen.includes(ask.id) ? "" : " — new";
  return [
    `**${index}. ${item.title}** (${by} #${item.number}, asked ${days} d ago)${fresh}`,
    `What happened: ${parsed.fields["What happened"] ?? ""}`,
    `Question: ${parsed.fields.Question ?? ""}`,
    ...parsed.options.map((o) => `- **${index}${o.letter}** — ${o.choice}`),
    `Recommended: ${parsed.fields.Recommended ?? ""}`,
    `If you say nothing: ${parsed.fields["If you say nothing"] ?? ""}`,
  ];
}

function waiting(inbox) {
  const numbers = [];
  let section = null;
  for (const line of inbox.split("\n")) {
    const heading = /^## (\S+)/.exec(line);
    if (heading !== null) section = heading[1];
    const item = /^[+ ] #(\d+) \d+d ([^|]*)\|/.exec(line);
    if (item === null) continue;
    const request = section === "session" && item[2].trim().startsWith("request:new");
    if ((SECTIONS.has(section) || request) && !numbers.includes(Number(item[1]))) {
      numbers.push(Number(item[1]));
    }
  }
  return numbers;
}

// why: the note under the option is the maintainer's own words and may hold an arrow too; what
// the answer started is on the option's line alone.
const started = (answer) => /^\*\*[A-D]\*\* — .*→\s*(\S+)/m.exec(answer.body ?? "")?.[1] ?? null;

function needsAsk(comments, now) {
  const { ask, answer, open } = standing(comments);
  if (open) return false;
  if (ask === null || answer === null) return true;
  const age = new Date(now) - new Date(answer.createdAt);
  return age >= (started(answer) === "wait" ? SNOOZE_DAYS * DAY_MS : DAY_MS);
}

function answerBody(option, note) {
  const said = note === undefined || note.trim() === "" ? [] : ["", `> ${note.trim()}`];
  return [
    "## Answer",
    "",
    `**${option.letter}** — ${option.choice} → ${option.starts}`,
    ...said,
    "",
    RELAYED,
  ].join("\n");
}

// why: as in `standing`, a newer Ask replaces an older one nobody answered; the older is not
// counted as asked or as open.
function pairs(comments) {
  const found = [];
  for (const comment of comments) {
    const last = found.at(-1);
    if (ASK.test(comment.body ?? "")) {
      if (last !== undefined && last.answer === null) found.pop();
      found.push({ ask: comment, answer: null });
    } else if (ANSWER.test(comment.body ?? "") && last !== undefined && last.answer === null) {
      last.answer = comment;
    }
  }
  return found;
}

// why: an even number of answers has two middle ones; the median is their mean.
function middle(sorted) {
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  return Math.round((lower + upper) / 2);
}

function counts(items, now, days) {
  const since = new Date(now).getTime() - days * DAY_MS;
  const asked = items
    .flatMap((i) => pairs(i.comments))
    .filter((p) => new Date(p.ask.createdAt) >= since);
  const answered = asked.filter((p) => p.answer !== null);
  const letter = (text) => /^\*\*([A-D])\*\*/m.exec(text)?.[1];
  const recommended = answered.filter(
    (p) =>
      /^([A-D])\b/.exec(parseAsk(p.ask.body).fields.Recommended ?? "")?.[1] ===
      letter(p.answer.body),
  );
  const hours = answered
    .map((p) => (new Date(p.answer.createdAt) - new Date(p.ask.createdAt)) / (60 * 60 * 1000))
    .sort((a, b) => a - b);
  const median = hours.length === 0 ? "" : ` Median ${middle(hours)} h to an answer.`;
  const count = (word) => answered.filter((p) => started(p.answer) === word).length;
  return [
    `Asks, last ${days} days: ${asked.length} asked, ${answered.length} answered ` +
      `(${recommended.length} as recommended), ${asked.length - answered.length} open.${median}`,
    `Answers started: continue ${count("continue")}, close ${count("close")}, ` +
      `wait ${count("wait")}, adopt ${count("adopt")}.`,
  ].join("\n");
}

function gh(args, input) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function github(repo) {
  // why: the search's day and the exact cut-off of the counts come from one reading of the clock.
  const now = new Date().toISOString();
  const comments = (number) =>
    JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments`]))
      .flat()
      .map((c) => ({ id: c.id, body: c.body ?? "", createdAt: c.created_at }));
  const item = (i) => ({
    number: i.number,
    title: i.title,
    pr: i.pull_request !== undefined,
    author: i.user?.login ?? "ghost",
    createdAt: i.created_at,
    comments: comments(i.number),
  });
  const kind = (it) => (it.pr ? "pr" : "issue");
  return {
    now,
    labelled: () =>
      JSON.parse(
        gh([
          "api",
          "--paginate",
          "--slurp",
          "-X",
          "GET",
          `repos/${repo}/issues`,
          "-f",
          `labels=${LABEL}`,
          "-f",
          "state=open",
          "-f",
          "per_page=100",
        ]),
      )
        .flat()
        .map(item),
    one: (number) => item(JSON.parse(gh(["api", `repos/${repo}/issues/${number}`]))),
    recent: (days) => {
      const day = new Date(new Date(now) - days * DAY_MS).toISOString().slice(0, 10);
      const q = `repo:${repo} "## Ask" in:comments updated:>=${day}`;
      return JSON.parse(
        gh([
          "api",
          "--paginate",
          "--slurp",
          "-X",
          "GET",
          "search/issues",
          "-f",
          `q=${q}`,
          "-f",
          "per_page=100",
        ]),
      )
        .flatMap((page) => page.items)
        .map(item);
    },
    comment: (it, body) =>
      gh(
        ["api", "-X", "POST", `repos/${repo}/issues/${it.number}/comments`, "--input", "-"],
        JSON.stringify({ body }),
      ),
    // why: the gh shim lets a sub-agent change labels only through `gh issue|pr edit`.
    label: (it, flag) => gh([kind(it), "edit", String(it.number), "-R", repo, flag, LABEL]),
    close: (it) => gh([kind(it), "close", String(it.number), "-R", repo]),
  };
}

function world(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const find = (number) => data.items.find((i) => i.number === number);
  const would = (what) => console.log(`would: ${what}`);
  return {
    now: data.now,
    labelled: () => data.items.filter((i) => standing(i.comments).open),
    one: (number) => find(number) ?? usage(`#${number} is not in the world file`),
    recent: () => data.items,
    comment: (it, body) => would(`comment on #${it.number}:\n${body}`),
    label: (it, flag) => would(`${flag} ${LABEL} on #${it.number}`),
    close: (it) => would(`close #${it.number}`),
  };
}

function usage(text) {
  console.error(`ask: ${text}`);
  process.exit(2);
}

function stateFile(given) {
  if (given !== undefined) return given;
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return path.join(common, "asks-state.json");
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { shown: [], seen: [] };
  }
}

function readAsk(file) {
  if (file === undefined) usage("--file <ask.md> is required");
  const body = fs.readFileSync(file, "utf8").trim();
  const found = problems(body);
  if (found.length === 0) return body.endsWith(FOOTER) ? body : `${body}\n\n${FOOTER}`;
  for (const line of found) console.log(`B ${line}`);
  console.log("The form: docs/internal/templates/ask.md");
  return process.exit(1);
}

function post(source, number, file) {
  const body = readAsk(file);
  const item = source.one(number);
  if (standing(item.comments).open) {
    console.log(`ask: #${number} has an Ask nobody answered. One question at a time: it waits.`);
    process.exit(1);
  }
  source.comment(item, body);
  source.label(item, "--add-label");
  console.log(`asked: #${number}`);
}

function list(source, values) {
  const file = stateFile(values.state);
  const before = readState(file);
  const { text, shown } = message(
    source.labelled(),
    source.now,
    Number(values.max ?? 5),
    before.seen,
  );
  console.log(text);
  if (!values.save) return;
  const seen = [...new Set([...before.seen, ...shown.map((s) => s.ask)])].slice(-500);
  fs.writeFileSync(file, `${JSON.stringify({ shown, seen }, null, 2)}\n`);
}

function missing(source, values) {
  const max = Number(values.max ?? 3);
  const found = [];
  // why: one read of comments per candidate, so a long inbox costs a bounded number of calls.
  for (const number of waiting(fs.readFileSync(0, "utf8")).slice(0, max * 5)) {
    if (found.length === max) break;
    if (needsAsk(source.one(number).comments, source.now)) found.push(number);
  }
  console.log(`write: ${found.length === 0 ? "none" : found.map((n) => `#${n}`).join(" ")}`);
}

function answer(source, [ref, letter], values) {
  if (ref === undefined || !/^([A-D]|go)$/.test(letter ?? "")) usage("answer <ref> <letter>|go");
  if (ref === "all" && letter !== "go") usage("answer all go");
  const shown = readState(stateFile(values.state)).shown;
  const numbers = ref === "all" ? shown.map((s) => s.number) : [numbered(ref, shown)];
  if (numbers.length === 0) console.log("ask: the last list showed no Ask.");
  const failed = numbers.filter((number) => !answerOne(source, number, letter, values.note));
  if (failed.length > 0) process.exit(1);
}

function numbered(ref, shown) {
  const number = ref.startsWith("#") ? Number(ref.slice(1)) : shown[Number(ref) - 1]?.number;
  if (Number.isInteger(number)) return number;
  console.log(`ask: no Ask numbered ${ref} in the last list. Name it as #<n>.`);
  return process.exit(1);
}

function answerOne(source, number, letter, note) {
  const item = source.one(number);
  const { ask, open } = standing(item.comments);
  if (!open) {
    console.log(`ask: #${number} has no open Ask: it was answered, or never asked.`);
    return false;
  }
  const parsed = parseAsk(ask.body);
  const pick = letter === "go" ? /^([A-D])\b/.exec(parsed.fields.Recommended ?? "")?.[1] : letter;
  const option = parsed.options.find((o) => o.letter === pick);
  if (option === undefined) {
    console.log(`ask: the Ask on #${number} has no option ${pick ?? "it recommends"}.`);
    return false;
  }
  source.comment(item, answerBody(option, note));
  source.label(item, "--remove-label");
  if (option.starts === "close") source.close(item);
  console.log(`then: ${option.starts} #${number}`);
  return true;
}

const COMMANDS = {
  post(source, values, [number]) {
    if (!/^\d+$/.test(number ?? "")) usage("post <n> --file <ask.md>");
    post(source, Number(number), values.file);
  },
  list,
  missing,
  answer: (source, values, rest) => answer(source, rest, values),
  counts(source, values) {
    const days = Number(values.days ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > 365) usage("--days takes 1 to 365");
    console.log(counts(source.recent(days), source.now, days));
  },
};

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: "string" },
      max: { type: "string" },
      save: { type: "boolean" },
      state: { type: "string" },
      note: { type: "string" },
      world: { type: "string" },
      days: { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  if (command === "lint") {
    readAsk(values.file);
    console.log("ask: ok");
    return;
  }
  if (!Object.hasOwn(COMMANDS, command ?? "")) {
    usage("lint | post | list | missing | answer | counts; the header says how");
  }
  const source = values.world === undefined ? github(repository()) : world(values.world);
  COMMANDS[command](source, values, rest);
}

main();
