#!/usr/bin/env node
// `gh` as agents run it: `.agents/shims/gh` starts this with gh's own arguments. It checks the
// body the call posts against `body-rules.mjs` (delivery rules 2, 8 and 12), then runs the real
// `gh` (the next one on PATH) with the same arguments, input and exit code.
//
// A body is checked where gh takes one:
//
//   gh issue|pr comment|create|edit   --body/-b <text>, --body-file/-F <file> (`-` is stdin)
//   gh issue|pr close                 --comment/-c <text>
//   gh api                            -f/--raw-field body=<text>, -F/--field body=<text> or
//                                     body=@<file>, --input <file> whose JSON has a string `body`
//
// A defect prints `Refused: ...` on stderr and exits 1; nothing is posted. Every other call, and
// one whose body file this cannot read, goes to gh unchanged, which reports its own errors. A
// body that can be read only once (stdin, `/dev/stdin`, a `<(...)` pipe) is read here and handed
// to gh as the same bytes: on stdin, or as a copy in a file that replaces the pipe's name; the
// copy is removed on every exit, a refusal included.
//
// In a sub-agent's call (the tool guard exports `SIMLOCK_GH_AGENT` into each of them, and refuses
// one that names it) the label rules of `gh-labels.mjs` apply too, on gh's real arguments.
//
// These checks stop the forms agents use, and mistakes; a call built to evade them (through a
// script file or another interpreter, say) is stopped only at the merge gate: `pr-body-check.mjs`,
// and the author check of PR #1944.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bodyDefects } from "./body-rules.mjs";
import { ghArgs } from "./gh-argv.mjs";
import { labelRefusal } from "./gh-labels.mjs";

const SHIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "shims");
const BODY_VERBS = new Set(["comment", "create", "edit", "close"]);
const FIELD_FLAGS = new Set(["--field", "--raw-field"]);
// why: Linux cannot reopen a socket through `/dev/stdin`, and node's child stdin is one, so a
// name of the shim's own stdin is read from the descriptor itself.
const OWN_STDIN = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);

const argv = process.argv.slice(2);
// why: gh reads stdin itself unless the body comes from it, so it is read here only then.
let stdin;
const copies = new Map();
const texts = new Map();
export function postRefusal(words, read, worker) {
  const body = postedBody(words, read);
  const defects = body === null ? [] : bodyDefects(body);
  if (!defects.length) return worker ? labelRefusal(words, read) : null;
  const reason = defects.join(" ");
  return `Refused: ${reason[0].toLowerCase()}${reason.slice(1)} Fix the body and post again.`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on("exit", removeCopies);
  const reason = postRefusal(argv, fileText, process.env.SIMLOCK_GH_AGENT);
  if (reason) {
    process.stderr.write(`${reason}\n`);
    process.exit(1);
  }
  const real = spawnSync("gh", argv.map(withCopies), {
    stdio: [stdin === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    ...(stdin !== undefined && { input: stdin }),
    env: { ...process.env, PATH: pathWithoutShims() },
  });
  if (real.error !== undefined) {
    process.stderr.write(
      `gh: no gh on PATH besides ${SHIMS} (${real.error.code ?? real.error.message})\n`,
    );
    process.exit(127);
  }
  process.exit(real.status ?? 1);
}

// why: null when the call posts no body, or names a file this cannot read; the flags are read as
// gh reads them (`gh-argv.mjs`), so `-R o/r` first or `-fbody=` glued changes nothing.
function postedBody(words, read) {
  const args = ghArgs(words);
  if ((args.group === "issue" || args.group === "pr") && BODY_VERBS.has(args.verb))
    return issueBody(args, read);
  return args.group === "api" ? apiBody(args, read) : null;
}

function issueBody(args, read) {
  const [inline, file] = args.verb === "close" ? ["--comment", null] : ["--body", "--body-file"];
  const found = args.flags.find((f) => f.name === inline || f.name === file);
  if (found === undefined) return null;
  return found.name === file ? read(found.value ?? "") : (found.value ?? "");
}

function apiBody(args, read) {
  for (const f of args.flags) {
    if (f.name === "--input" && f.value !== undefined) {
      const json = jsonBody(read(f.value));
      if (json !== undefined) return json;
    } else if (FIELD_FLAGS.has(f.name) && (f.value ?? "").startsWith("body=")) {
      const text = f.value.slice("body=".length);
      return f.name === "--field" && text.startsWith("@") ? read(text.slice(1)) : text;
    }
  }
  return null;
}

// why: undefined goes on to the next argument, null stops at a file that holds no JSON.
function jsonBody(text) {
  if (text === null) return null;
  try {
    const json = JSON.parse(text);
    return typeof json?.body === "string" ? json.body : undefined;
  } catch {
    return null;
  }
}

function removeCopies() {
  for (const copy of copies.values())
    fs.rmSync(path.dirname(copy), { recursive: true, force: true });
}

// why: stdin and a pipe give their bytes once, so each file is read once and remembered.
function fileText(file) {
  if (!texts.has(file)) texts.set(file, readText(file));
  return texts.get(file);
}

function readText(file) {
  try {
    if (file === "-") {
      stdin = fs.readFileSync(0);
      return stdin.toString("utf8");
    }
    if (fs.statSync(file).isFile() && !/^\/(?:dev|proc)\//.test(file))
      return fs.readFileSync(file, "utf8");
    return copied(file);
  } catch {
    return null;
  }
}

// why: a pipe or a device gives its bytes once; reading it here would leave gh an empty body.
function copied(file) {
  const bytes = fs.readFileSync(OWN_STDIN.has(file) ? 0 : file);
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gh-shim-")), "body");
  fs.writeFileSync(copy, bytes);
  copies.set(file, copy);
  return bytes.toString("utf8");
}

// why: the pipe's name as a value, `--flag=<name>`, or `body=@<name>`.
function withCopies(word) {
  for (const [from, to] of copies) {
    if (word === from) return to;
    for (const lead of ["=", "=@"])
      if (word.endsWith(`${lead}${from}`)) return `${word.slice(0, -from.length)}${to}`;
  }
  return word;
}

// why: the folder may sit on PATH under another spelling (a symlink, a drive letter's case).
function pathWithoutShims() {
  const same = (dir) => {
    try {
      return fs.realpathSync(dir).toLowerCase() === fs.realpathSync(SHIMS).toLowerCase();
    } catch {
      return false;
    }
  };
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir !== "" && !same(dir))
    .join(path.delimiter);
}
