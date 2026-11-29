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
// one whose body file this cannot read, goes to gh unchanged, which reports its own errors.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bodyDefects } from "./body-rules.mjs";

const SHIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "shims");
const BODY_VERBS = new Set(["comment", "create", "edit", "close"]);
const FIELD_FLAGS = new Set(["-f", "-F", "--field", "--raw-field"]);

const argv = process.argv.slice(2);
// why: gh reads stdin itself unless the body comes from it, so it is read here only then.
let stdin;
const body = postedBody();
const defects = body === null ? [] : bodyDefects(body);
if (defects.length > 0) {
  const reason = defects.join(" ");
  process.stderr.write(
    `Refused: ${reason[0].toLowerCase()}${reason.slice(1)} Fix the body and post again.\n`,
  );
  process.exit(1);
}
if (process.env.SIMLOCK_GH_SHIM === SHIMS) {
  process.stderr.write(`gh: ${SHIMS} is on PATH twice under two names; no other gh found\n`);
  process.exit(127);
}
const real = spawnSync("gh", argv, {
  stdio: [stdin === undefined ? "inherit" : "pipe", "inherit", "inherit"],
  ...(stdin !== undefined && { input: stdin }),
  env: { ...process.env, PATH: pathWithoutShims(), SIMLOCK_GH_SHIM: SHIMS },
});
if (real.error !== undefined) {
  process.stderr.write(`gh: ${real.error.message}\n`);
  process.exit(127);
}
process.exit(real.status ?? 1);

// why: null when the call posts no body, or names a file this cannot read.
function postedBody() {
  const [group, verb] = argv;
  if ((group === "issue" || group === "pr") && BODY_VERBS.has(verb)) return issueBody(verb);
  return group === "api" ? apiBody() : null;
}

function issueBody(verb) {
  const inline = verb === "close" ? ["--comment", "-c"] : ["--body", "-b"];
  const files = verb === "close" ? [] : ["--body-file", "-F"];
  for (let i = 2; i < argv.length; i++) {
    const [flag, value] = splitFlag(i);
    if (inline.includes(flag)) return value ?? "";
    if (files.includes(flag)) return fileText(value ?? "");
  }
  return null;
}

function apiBody() {
  for (let i = 1; i < argv.length; i++) {
    const [flag, value] = splitFlag(i);
    if (flag === "--input" && value !== undefined) {
      const json = jsonBody(fileText(value));
      if (json !== undefined) return json;
    } else if (FIELD_FLAGS.has(flag) && (value ?? "").startsWith("body=")) {
      const text = value.slice("body=".length);
      const file = (flag === "-F" || flag === "--field") && text.startsWith("@");
      return file ? fileText(text.slice(1)) : text;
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

function fileText(file) {
  try {
    if (file !== "-") return fs.readFileSync(file, "utf8");
    stdin = fs.readFileSync(0);
    return stdin.toString("utf8");
  } catch {
    return null;
  }
}

// why: `--flag value` and `--flag=value` are the same flag.
function splitFlag(i) {
  const word = argv[i];
  const eq = word.indexOf("=");
  if (word.startsWith("--") && eq !== -1) return [word.slice(0, eq), word.slice(eq + 1)];
  return [word, argv[i + 1]];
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
